import { isServerManagedCredential } from "./mcp/mcpServerSignIn.js";
import { traceDiagnosticPhase } from "../../core/utils/performanceDiagnostics.js";
/**
 * Vault Sync Service — syncs local custom keys (macOS Keychain) to cloud vault
 * (GCP Secret Manager) via the memory server.
 *
 * Flow:
 *   1. On init: push local keys that changed since last successful sync
 *   2. On init: pull user-scoped vault key names for cross-device awareness (names only)
 *   3. On key change: push updated keys → cloud vault
 *
 * Pull uses scope=user only (acting user via external_user_id). Cloud app host
 * uses scope=context for ACL union. Canonical vault: one secret per key name.
 *
 * The cloud proxy at /api/cloud/vault/* forwards to /v1/cloud/vault/*
 * on the memory server, attaching the user's PAPR_API_KEY automatically.
 */

import {
  mapCustomKeyMetadataToVaultEntry,
  resolveActiveNamespaceId,
} from "../../core/utils/cloudReposScope.js";
import {
  mapCloudVaultPermission,
  shouldPushKeyToCloud,
  type SharedVaultKeyInput,
} from "../../core/storage/sharedVaultMirror.js";
import type { CloudVaultKeyEntry } from "../../core/utils/cloudReposScope.js";
import type { IntegrationKeyVaultAudience } from "../../core/storage/customKeysVault.js";
import { getCustomKeysService } from "./CustomKeysService.js";
import { resolveVaultKeySource } from "./cloudAgentGateway/resolveCloudProviderAuth.js";
import {
  isPaprCloudPaused,
  isPaprSubscriptionBlockedMessage,
  reportPaprQuotaError,
} from "../../core/utils/paprQuota.js";
import { getPaprApiKey } from "../utils/keyResolver.js";
import { waitForGatewayRoutesReady } from "./gatewayReadiness.js";
import { mapWithConcurrency } from "../utils/mapWithConcurrency.js";
import { VAULT_KEY_READ_CONCURRENCY } from "./vaultKeyReadConcurrency.js";
import {
  isRetryableVaultPushError,
  vaultPushRetryDelayMs,
} from "./vaultPushRetry.js";

interface VaultSyncRouteOpts {
  /** Caller already waited on gateway routes (full sync). */
  skipRoutesReady?: boolean;
}

const GATEWAY_PORT = parseInt(process.env.GATEWAY_PORT ?? "18789", 10);
const GATEWAY_ROUTES_WAIT_MS = 120_000;
const PUSH_TIMEOUT_MS = 120_000; // 52 keys × ~2s each on GCP Secret Manager
const PULL_SHARED_TIMEOUT_MS = 60_000; // returns values — can be slow with many org keys

interface VaultShareConflict {
  name: string;
  reason?: string;
  ownerUserId?: string;
  shareScope?: string;
}

interface VaultSyncResponse {
  synced: number;
  created: string[];
  updated: string[];
  unchanged?: string[];
  deleted: string[];
  conflicts?: VaultShareConflict[];
}

interface VaultPullSharedKeyResponse {
  name: string;
  value: string;
  shareScope: "namespace" | "org";
  syncedAt?: string;
  permission?: string;
  clientAccess?: "server" | "client";
  source?: string;
  ownerUserId?: string;
  penAccess?: "read" | "ask" | "full" | null;
}

interface VaultPullSharedResponse {
  keys: VaultPullSharedKeyResponse[];
}

interface VaultPullOwnKeyResponse {
  name: string;
  value: string;
  shareScope: "user" | "namespace" | "org" | "members";
  permission?: string;
  clientAccess?: "server" | "client";
  penAccess?: "read" | "ask" | "full" | null;
  allowedUserIds?: string[] | null;
}

interface VaultPullOwnResponse {
  keys: VaultPullOwnKeyResponse[];
}

interface VaultDeleteResponse {
  deleted: string[];
  not_found: string[];
}

export interface SyncKeyVaultChangeInput {
  name: string;
  previousAudience?: IntegrationKeyVaultAudience | null;
  nextAudience?: IntegrationKeyVaultAudience | null;
  targetOrgId?: string;
  mode: "delete" | "update";
}

export interface SyncKeyVaultChangeResult {
  deleted: string[];
  notFound: string[];
  push: VaultSyncResponse | null;
}

type VaultSyncStatus = "idle" | "syncing" | "error" | "disabled";

interface VaultState {
  status: VaultSyncStatus;
  lastSyncAt: string | null;
  lastError: string | null;
  keyCount: number;
  /** Other workspaces that refused the last "all workspaces" key push. */
  workspaceFanOutFailures?: import("./vaultWorkspaceFanOut.js").FanOutFailure[];
}

const VAULT_PUSH_DEBOUNCE_MS = 2_000;

export class VaultSyncService {
  private state: VaultState = {
    status: "idle",
    lastSyncAt: null,
    lastError: null,
    keyCount: 0,
  };

  private pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pushInFlight: Promise<VaultSyncResponse | null> | null = null;
  private pushPendingAfterInflight = false;
  /** Retry after a push failed for a transient reason (see vaultPushRetry.ts). */
  private pushRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private pushRetryAttempt = 0;
  private fullSyncInFlight: Promise<VaultSyncResponse | null> | null = null;
  private workspaceController = new AbortController();
  private workspacePaused = false;
  private readonly localWrites = new Set<Promise<unknown>>();
  /** Keys set to "all workspaces" in the last build (orgs/_shared). */
  private allWorkspaceKeyNames = new Set<string>();
  private fanOutInFlight: Promise<void> | null = null;
  private fanOutPending: { entries: CloudVaultKeyEntry[]; signal: AbortSignal } | null = null;

  /** Fence outgoing work before workspace paths or credentials change. */
  async beginWorkspaceSwitch(): Promise<void> {
    this.workspacePaused = true;
    this.workspaceController.abort();
    this.workspaceController = new AbortController();
    if (this.pushDebounceTimer) clearTimeout(this.pushDebounceTimer);
    this.pushDebounceTimer = null;
    this.clearPushRetry();
    this.pushPendingAfterInflight = false;
    this.pushInFlight = null;
    this.fullSyncInFlight = null;
    this.state = { status: "idle", lastSyncAt: null, lastError: null, keyCount: 0 };
    // Finish already-dispatched keychain writes before the caller changes workspace.
    await Promise.allSettled([...this.localWrites]);
  }

  private async applyForWorkspace<T>(signal: AbortSignal, apply: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const task = apply();
    this.localWrites.add(task);
    try { return await task; } finally { this.localWrites.delete(task); }
  }

  private isCurrent(signal: AbortSignal): boolean {
    return !this.workspacePaused && !signal.aborted;
  }
  private initializeInFlight: Promise<void> | null = null;

  private readonly gatewayPort: number;

  constructor(opts?: { gatewayPort?: number }) {
    this.gatewayPort = opts?.gatewayPort ?? GATEWAY_PORT;
  }

  getState(): VaultState {
    return { ...this.state };
  }

  /** True while startup init or a coalesced full sync / push is in flight. */
  isSyncBusy(): boolean {
    return (
      this.initializeInFlight !== null ||
      this.fullSyncInFlight !== null ||
      this.pushInFlight !== null
    );
  }

  /**
   * Initialize: push local keys to cloud, then pull to discover cross-device keys.
   */
  async initialize(): Promise<void> {
    if (this.initializeInFlight) {
      await this.initializeInFlight;
      return;
    }

    this.initializeInFlight = this.initializeOnce();
    try {
      await this.initializeInFlight;
    } finally {
      this.initializeInFlight = null;
    }
  }

  private async initializeOnce(): Promise<void> {
    const signal = this.workspaceController.signal;
    console.log("[VaultSync] Initializing...");

    const paprKey = await getPaprApiKey();
    if (!paprKey) {
      console.warn("[VaultSync] No PAPR_API_KEY — vault sync disabled");
      this.state.status = "disabled";
      return;
    }

    try {
      const pushed = await this.runFullSync();
      if (!this.isCurrent(signal)) return;
      if (!pushed) {
        // Gateway may start before Electron IPC is ready; retry once keys are readable.
        setTimeout(() => {
          if (!this.isCurrent(signal)) return;
          void this.enqueuePush().then((retry) => {
            if (retry) {
              console.log(
                `[VaultSync] Delayed push synced ${retry.synced} keys`,
              );
            }
          });
        }, 15_000);
      }
      console.log(
        `[VaultSync] Ready — ${this.state.keyCount} keys synced`,
      );
    } catch (err) {
      const msg = (err as Error).message;
      console.error("[VaultSync] Init failed:", msg);
      this.state.status = "error";
      this.state.lastError = msg;
    }
  }

  /**
   * Push → restore own keys missing here → pull shared mirrors (coalesced).
   * Use on init and workspace switch so overlapping callers share one run.
   */
  async runFullSync(): Promise<VaultSyncResponse | null> {
    if (this.workspacePaused) return null;
    if (this.fullSyncInFlight) return this.fullSyncInFlight;
    const task = traceDiagnosticPhase("vault:full-sync", () => this.runFullSyncOnce());
    this.fullSyncInFlight = task;
    try {
      return await task;
    } finally {
      if (this.fullSyncInFlight === task) this.fullSyncInFlight = null;
    }
  }

  private async runFullSyncOnce(): Promise<VaultSyncResponse | null> {
    const signal = this.workspaceController.signal;
    const { yieldToInteractiveHotPath } = await import(
      "./gatewayBackgroundWork.js"
    );
    await yieldToInteractiveHotPath("VaultSync.runFullSync");
    await this.ensureGatewayRoutesReady();
    if (!this.isCurrent(signal)) return null;
    this.state.lastError = null;
    this.state.status = "syncing";
    const routeOpts: VaultSyncRouteOpts = { skipRoutesReady: true };
    const pushed = await traceDiagnosticPhase("vault:push", () =>
      this.enqueuePush(routeOpts),
    );
    if (!this.isCurrent(signal)) return null;
    // Sequential on purpose: the shared-mirror write reloads the org key file from
    // disk, so running it alongside restore can drop a key restore just added.
    await traceDiagnosticPhase("vault:restore-own-keys", () =>
      this.pullKeys(routeOpts),
    );
    if (!this.isCurrent(signal)) return null;
    await traceDiagnosticPhase("vault:pull-shared-keys", () =>
      this.pullSharedKeys(routeOpts),
    );
    if (this.isCurrent(signal) && this.state.lastError) {
      throw new Error(`Vault sync incomplete: ${this.state.lastError}`);
    }
    if (this.isCurrent(signal)) this.state.status = "idle";
    return pushed;
  }

  private async ensureGatewayRoutesReady(): Promise<void> {
    await traceDiagnosticPhase("vault:wait-for-routes", async () => {
      const ready = await waitForGatewayRoutesReady(GATEWAY_ROUTES_WAIT_MS);
      if (!ready) throw Object.assign(new Error("Gateway routes not ready"), { name: "TimeoutError" });
    }, true);
  }

  /**
   * Push all local custom keys to the cloud vault (coalesced — concurrent calls share one push).
   */
  async pushAllKeys(): Promise<VaultSyncResponse | null> {
    return this.enqueuePush();
  }

  private async enqueuePush(
    opts?: VaultSyncRouteOpts,
  ): Promise<VaultSyncResponse | null> {
    if (this.workspacePaused) return null;
    if (this.pushInFlight) return this.pushInFlight;
    const signal = this.workspaceController.signal;
    const task = this.pushAllKeysUncoalesced(opts);
    this.pushInFlight = task;
    try {
      return await task;
    } finally {
      if (this.pushInFlight === task) {
        this.pushInFlight = null;
        const rerun = this.pushPendingAfterInflight;
        this.pushPendingAfterInflight = false;
        if (rerun && this.isCurrent(signal)) this.scheduleDebouncedPushAll();
      }
    }
  }

  /**
   * Debounced full push after list-wide cache invalidation (IPC / workspace switch).
   */
  scheduleDebouncedPushAll(): void {
    this.schedulePushAfterKeyChange("(all keys)", "changed");
  }

  /** Build vault push payload on gateway (keychain IPC stays in parent). */
  async buildVaultPushEntriesForBackground(): Promise<CloudVaultKeyEntry[]> {
    if (isPaprCloudPaused()) {
      return [];
    }

    const customKeys = getCustomKeysService();
    const keyList = await customKeys.listKeys();
    if (keyList.length === 0) {
      this.state.keyCount = 0;
      return [];
    }

    const eligible = keyList.filter(
      (meta) => meta.scope !== "global" && shouldPushKeyToCloud(meta),
    );
    this.allWorkspaceKeyNames = new Set(
      eligible.filter((meta) => meta.scope === "shared").map((meta) => meta.name),
    );

    const mapped = await mapWithConcurrency(
      eligible,
      VAULT_KEY_READ_CONCURRENCY,
      async (meta) => this.readVaultPushEntry(customKeys, meta),
    );

    return mapped.filter((entry): entry is CloudVaultKeyEntry => entry !== null);
  }

  private async readVaultPushEntry(
    customKeys: ReturnType<typeof getCustomKeysService>,
    meta: Awaited<ReturnType<typeof customKeys.listKeys>>[number],
  ): Promise<CloudVaultKeyEntry | null> {
    try {
      const value = await customKeys.getKeyByName(meta.name);
      if (!value) {
        return null;
      }
      // Signed in through the server: the vault copy is the source of truth
      // (server holds the refresh token). Never push this Mac's copy back.
      if (isServerManagedCredential(value)) {
        return null;
      }
      return mapCustomKeyMetadataToVaultEntry({
        meta: {
          name: meta.name,
          permission: meta.permission,
          clientAccess: meta.clientAccess,
          vaultAudience: meta.vaultAudience,
          vaultAudienceMemberIds: meta.vaultAudienceMemberIds,
          orgScope: meta.orgScope,
          organizationId: meta.organizationId,
          source: meta.source,
          managedBy: meta.managedBy,
          oauthProvider: meta.oauthProvider,
          description: meta.description,
        },
        value,
        source: resolveVaultKeySource(
          {
            name: meta.name,
            source: meta.source,
            managedBy: meta.managedBy,
            oauthProvider: meta.oauthProvider,
            description: meta.description,
          },
          value,
        ),
      });
    } catch (err) {
      console.warn(
        `[VaultSync] Could not read key "${meta.name}":`,
        (err as Error).message,
      );
      return null;
    }
  }

  async applyVaultPushResultFromBackground(
    result: VaultSyncResponse,
  ): Promise<void> {
    this.state.status = "idle";
    this.state.lastSyncAt = new Date().toISOString();
    this.state.lastError = null;
    this.state.keyCount = result.synced;

    const customKeys = getCustomKeysService();
    await customKeys.reconcileShareSyncResult({
      conflicts: result.conflicts ?? [],
      syncedNames: [...result.created, ...result.updated],
    });

    if (result.conflicts && result.conflicts.length > 0) {
      console.warn(
        `[VaultSync] ${result.conflicts.length} key(s) not shared — name already taken in cloud vault`,
      );
    }

    console.log(
      `[VaultSync] Pushed ${result.synced} keys (${result.created.length} created, ${result.updated.length} updated${result.unchanged?.length ? `, ${result.unchanged.length} unchanged on server` : ""})`,
    );
  }

  private async pushAllKeysUncoalesced(
    opts?: VaultSyncRouteOpts,
  ): Promise<VaultSyncResponse | null> {
    const signal = this.workspaceController.signal;
    const { yieldToInteractiveHotPath } = await import(
      "./gatewayBackgroundWork.js"
    );
    await yieldToInteractiveHotPath("VaultSync.pushAll");
    if (!this.isCurrent(signal)) return null;
    if (isPaprCloudPaused()) {
      console.log(
        "[VaultSync] Skipping push — Papr Cloud paused (no active subscription)",
      );
      return null;
    }

    const vaultEntries = await traceDiagnosticPhase("vault:prepare-keys", () => this.buildVaultPushEntriesForBackground());
    if (!this.isCurrent(signal)) return null;
    if (vaultEntries.length === 0) {
      console.log("[VaultSync] No readable key values to push");
      return null;
    }

    const { filterVaultEntriesNeedingPush, markVaultPushFingerprints } =
      await import("../utils/vaultPushStateStore.js");
    if (!this.isCurrent(signal)) return null;
    const { toPush, skippedNames } = filterVaultEntriesNeedingPush(vaultEntries);
    this.startWorkspaceFanOut(vaultEntries, signal);
    if (skippedNames.length > 0) {
      console.log(
        `[VaultSync] Skipping ${skippedNames.length} unchanged key(s) locally (fingerprint match)`,
      );
    }
    if (toPush.length === 0) {
      console.log("[VaultSync] All keys match last push — skipping cloud sync");
      this.state.status = "idle";
      this.state.lastSyncAt = new Date().toISOString();
      this.state.keyCount = vaultEntries.length;
      return {
        synced: 0,
        created: [],
        updated: [],
        unchanged: skippedNames,
        deleted: [],
        conflicts: [],
      };
    }

    this.state.status = "syncing";
    this.state.keyCount = vaultEntries.length;
    console.log(
      `[VaultSync] Pushing ${toPush.length}/${vaultEntries.length} keys to vault (per-key shareScope)...`,
    );

    try {
      if (!opts?.skipRoutesReady) {
        await this.ensureGatewayRoutesReady();
      }
      const { pushVaultEntriesViaGatewayHttp } = await import(
        "./vaultSyncBackgroundPush.js"
      );
      if (!this.isCurrent(signal)) return null;
      const result = await traceDiagnosticPhase("vault:push-http", () => pushVaultEntriesViaGatewayHttp(
        this.gatewayPort,
        toPush,
        signal,
      ));
      if (!this.isCurrent(signal)) return null;
      if (!result) {
        this.state.status = "idle";
        return null;
      }
      // A key the server refused (name taken, org policy) did NOT reach the vault.
      // Fingerprinting it would skip it forever — e.g. after the blocker is resolved.
      const refused = new Set(
        (result.conflicts ?? []).map((c) => c.name.trim().toUpperCase()),
      );
      markVaultPushFingerprints(
        toPush.filter((entry) => !refused.has(entry.name.trim().toUpperCase())),
      );
      await traceDiagnosticPhase("vault:apply-push-result", () => this.applyForWorkspace(signal, () => this.applyVaultPushResultFromBackground(result)));
      this.clearPushRetry();
      return result;
    } catch (err) {
      const msg = (err as Error).message;
      if (isPaprSubscriptionBlockedMessage(msg)) {
        reportPaprQuotaError(err, "vault-sync");
        console.warn(
          "[VaultSync] Push paused — Papr Cloud subscription inactive",
        );
        return null;
      }
      if (!this.isCurrent(signal)) return null;
      this.state.status = "error";
      this.state.lastError = msg;
      console.error("[VaultSync] Push failed:", msg);
      this.schedulePushRetry(err, msg, signal);
      return null;
    }
  }

  private clearPushRetry(): void {
    if (this.pushRetryTimer) clearTimeout(this.pushRetryTimer);
    this.pushRetryTimer = null;
    this.pushRetryAttempt = 0;
  }

  /** Push again on a backoff when the failure can clear on its own (5xx, 429, network). */
  private schedulePushRetry(err: unknown, msg: string, signal: AbortSignal): void {
    if (!isRetryableVaultPushError(err, msg)) {
      this.clearPushRetry();
      return;
    }
    if (this.pushRetryTimer) return;
    const delayMs = vaultPushRetryDelayMs(this.pushRetryAttempt);
    this.pushRetryAttempt += 1;
    console.warn(
      `[VaultSync] Will retry vault push in ${Math.round(delayMs / 1000)}s (attempt ${this.pushRetryAttempt})`,
    );
    this.pushRetryTimer = setTimeout(() => {
      this.pushRetryTimer = null;
      if (!this.isCurrent(signal) || this.workspacePaused) return;
      void this.enqueuePush();
    }, delayMs);
    this.pushRetryTimer.unref?.();
  }

  /**
   * "All workspaces" personal keys (Claude/ChatGPT sign-in) must reach every
   * workspace's cloud vault, not just the open one — otherwise web runs elsewhere
   * keep a stale, revoked copy. Runs in the background so the active workspace's
   * push never waits on other orgs; one run at a time, the latest entries win.
   */
  private startWorkspaceFanOut(entries: CloudVaultKeyEntry[], signal: AbortSignal): void {
    if (this.allWorkspaceKeyNames.size === 0) return;
    if (this.fanOutInFlight) {
      this.fanOutPending = { entries, signal };
      return;
    }
    this.fanOutInFlight = this.fanOutToOtherWorkspaces(entries, signal).finally(() => {
      this.fanOutInFlight = null;
      const next = this.fanOutPending;
      this.fanOutPending = null;
      if (next && this.isCurrent(next.signal)) this.startWorkspaceFanOut(next.entries, next.signal);
    });
  }

  private async fanOutToOtherWorkspaces(
    entries: CloudVaultKeyEntry[],
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const { fanOutPersonalKeysToWorkspaces, selectFanOutEntries } = await import(
        "./vaultWorkspaceFanOut.js"
      );
      const personal = selectFanOutEntries(entries, this.allWorkspaceKeyNames);
      if (personal.length === 0 || !this.isCurrent(signal)) return;
      const { readActiveWorkspacePointer } = await import("../../core/utils/paprWorkspace.js");
      const { getPaprUserId } = await import("../utils/paprUserId.js");
      const { listMemberWorkspaceOrgIds } = await import("./vaultWorkspaceFanOut.js");
      const orgIds = listMemberWorkspaceOrgIds({ userId: getPaprUserId() });
      if (orgIds.length === 0) return;
      const result = await fanOutPersonalKeysToWorkspaces({
        gatewayPort: this.gatewayPort,
        entries: personal,
        activeOrgId: readActiveWorkspacePointer()?.organizationId,
        orgIds,
        signal,
      });
      if (!this.isCurrent(signal)) return;
      this.state.workspaceFanOutFailures = result.failures;
      if (result.pushed.length > 0) {
        console.log(
          `[VaultSync] Pushed ${personal.length} all-workspace key(s) to ${result.pushed.length} other workspace(s)`,
        );
      }
      for (const f of result.failures) {
        console.warn(
          `[VaultSync] Workspace ${f.organizationId} refused all-workspace keys (${f.status}): ${f.error}`,
        );
      }
    } catch (err) {
      if (signal.aborted) return;
      console.warn("[VaultSync] All-workspace key push failed:", (err as Error).message);
    }
  }

  /**
   * Restore keys this user owns that exist in the cloud vault but not on this
   * device (new or wiped Mac). Every key a user creates is backed up to their
   * vault unless it is "This device only", so it comes back automatically.
   * Never overwrites: names already on this device are sent as excludeNames and
   * the server does not even read their values.
   */
  async pullKeys(opts?: VaultSyncRouteOpts): Promise<string[]> {
    const signal = this.workspaceController.signal;
    if (!this.isCurrent(signal)) return [];
    if (isPaprCloudPaused()) {
      return [];
    }

    try {
      if (!opts?.skipRoutesReady) {
        await this.ensureGatewayRoutesReady();
      }
      const customKeys = getCustomKeysService();
      const localNames = (await customKeys.listKeys()).map((k) => k.name);
      if (!this.isCurrent(signal)) return [];

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PULL_SHARED_TIMEOUT_MS);
      const { mergeCloudActingUserBody } = await import("../utils/cloudActingUser.js");
      const data = await traceDiagnosticPhase("vault:pull-own-http", async () => {
        try {
          const resp = await fetch(
            `http://localhost:${this.gatewayPort}/api/cloud/vault/pull-own`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(
                mergeCloudActingUserBody({
                  namespace_id: resolveActiveNamespaceId() ?? undefined,
                  excludeNames: localNames,
                }),
              ),
              signal: AbortSignal.any([controller.signal, signal]),
            },
          );
          // Older memory servers don't have the route yet: nothing to restore.
          if (resp.status === 404) return { keys: [] } as VaultPullOwnResponse;
          if (!resp.ok) throw Object.assign(new Error(`Vault restore request failed (${resp.status})`), { status: resp.status });
          return await resp.json() as VaultPullOwnResponse;
        } finally { clearTimeout(timer); }
      });
      if (!this.isCurrent(signal)) return [];

      const have = new Set(localNames.map((n) => n.trim().toUpperCase()));
      const missing = selectKeysToRestore(data.keys ?? [], have);
      const restored = await this.applyForWorkspace(signal, () =>
        restoreOwnKeys(customKeys, missing),
      );
      if (restored.length > 0) {
        console.log(
          `[VaultSync] Restored ${restored.length} of your key(s) from the cloud vault (names omitted from logs)`,
        );
      }
      return restored;
    } catch (err) {
      if (!this.isCurrent(signal)) return [];
      this.state.status = "error";
      this.state.lastError = (err as Error).message;
      console.warn("[VaultSync] Restore failed:", (err as Error).message);
      return [];
    }
  }

  /**
   * Pull team/org shared keys into the local keychain (read-only mirrors).
   */
  async pullSharedKeys(opts?: VaultSyncRouteOpts): Promise<number> {
    const signal = this.workspaceController.signal;
    if (!this.isCurrent(signal)) return 0;
    if (isPaprCloudPaused()) {
      return 0;
    }

    const namespaceId = resolveActiveNamespaceId();
    if (!namespaceId) {
      console.log("[VaultSync] No active namespace — skipping shared vault pull");
      return 0;
    }

    try {
      if (!opts?.skipRoutesReady) {
        await this.ensureGatewayRoutesReady();
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PULL_SHARED_TIMEOUT_MS);

      const { mergeCloudActingUserBody } = await import(
        "../utils/cloudActingUser.js"
      );

      if (!this.isCurrent(signal)) { clearTimeout(timer); return 0; }
      const data = await traceDiagnosticPhase("vault:pull-shared-http", async () => {
        try {
          const resp = await fetch(
            `http://localhost:${this.gatewayPort}/api/cloud/vault/pull-shared`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(
                mergeCloudActingUserBody({ namespace_id: namespaceId }),
              ),
              signal: AbortSignal.any([controller.signal, signal]),
            },
          );
          if (!resp.ok) throw Object.assign(new Error(`Vault shared request failed (${resp.status})`), { status: resp.status });
          return await resp.json() as VaultPullSharedResponse;
        } finally { clearTimeout(timer); }
      });

      if (!this.isCurrent(signal)) return 0;
      const mirrors: SharedVaultKeyInput[] = (data.keys ?? []).map((key) => ({
        name: key.name,
        value: key.value,
        permission: mapCloudVaultPermission(key.permission),
        ...(key.penAccess ? { penAccess: key.penAccess } : {}),
        clientAccess: key.clientAccess ?? "server",
        vaultAudience: key.shareScope,
        sharedOwnerUserId: key.ownerUserId,
        sharedSyncedAt: key.syncedAt,
        source: key.source === "oauth" ? "oauth" : "manual",
      }));

      const customKeys = getCustomKeysService();
      const result = await traceDiagnosticPhase("vault:apply-shared-mirrors", () => this.applyForWorkspace(signal, () => customKeys.syncSharedMirrors(mirrors)));
      if (result.upserted > 0 || result.pruned > 0) {
        console.log(
          `[VaultSync] Shared mirrors updated (upserted=${result.upserted}, pruned=${result.pruned})`,
        );
      }
      return result.upserted;
    } catch (err) {
      if (!this.isCurrent(signal)) return 0;
      this.state.status = "error";
      this.state.lastError = (err as Error).message;
      console.warn("[VaultSync] Shared pull failed:", (err as Error).message);
      return 0;
    }
  }

  /**
   * Delete one canonical vault secret (and any legacy path copies) by key name.
   */
  async deleteKeyByName(
    name: string,
    targetOrgId?: string,
  ): Promise<VaultDeleteResponse> {
    const trimmedName = name.trim();
    if (!trimmedName) {
      return { deleted: [], not_found: [] };
    }

    const namespaceId = resolveActiveNamespaceId();
    const { mergeCloudActingUserBody } = await import(
      "../utils/cloudActingUser.js"
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);

    try {
      await this.ensureGatewayRoutesReady();

      const resp = await fetch(
        `http://localhost:${this.gatewayPort}/api/cloud/vault/delete`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            mergeCloudActingUserBody({
              ...(namespaceId ? { namespace_id: namespaceId } : {}),
              keys: [
                {
                  name: trimmedName,
                  // "_shared"/"_local" are local folder names, not orgs.
                  ...(targetOrgId?.trim() &&
                  !["_shared", "_local"].includes(targetOrgId.trim())
                    ? { targetOrgId: targetOrgId.trim() }
                    : {}),
                },
              ],
            }),
          ),
          signal: controller.signal,
        },
      );

      if (!resp.ok) {
        const text = await resp.text();
        throw new Error(`Vault delete failed (${resp.status}): ${text.slice(0, 200)}`);
      }

      const result = (await resp.json()) as VaultDeleteResponse;
      if (result.deleted.length > 0) {
        const { forgetVaultPushFingerprint } = await import(
          "../utils/vaultPushStateStore.js"
        );
        forgetVaultPushFingerprint(trimmedName);
        console.log(
          `[VaultSync] Deleted cloud vault key "${trimmedName}" (canonical + legacy cleanup)`,
        );
      }
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Owner delete or audience change: delete canonical secret or re-push labels/value.
   */
  async syncKeyVaultChange(
    input: SyncKeyVaultChangeInput,
  ): Promise<SyncKeyVaultChangeResult> {
    const trimmedName = input.name.trim();
    if (!trimmedName) {
      return { deleted: [], notFound: [], push: null };
    }

    let deleteResult: VaultDeleteResponse = { deleted: [], not_found: [] };
    if (input.mode === "delete") {
      deleteResult = await this.deleteKeyByName(trimmedName, input.targetOrgId);
    }

    let push: VaultSyncResponse | null = null;
    if (input.mode === "update") {
      push = await this.enqueuePush();
    }

    return {
      deleted: deleteResult.deleted,
      notFound: deleteResult.not_found,
      push,
    };
  }

  /** Push + pull after org/namespace workspace switch (non-blocking). */
  syncForWorkspaceSwitch(): void {
    this.workspacePaused = false;
    const signal = this.workspaceController.signal;
    console.log("[VaultSync] Re-syncing vault for workspace switch (background)...");
    void import("./gatewayBackgroundWork.js").then(({ scheduleCoalescedBackgroundWork }) => {
      if (!this.isCurrent(signal)) return;
      scheduleCoalescedBackgroundWork("vault:workspace-switch", async () => {
        if (!this.isCurrent(signal)) return;
        await this.runFullSync();
      });
    });
  }

  /**
   * Coalesce rapid key changes (e.g. LinkedIn cookie refresh delete+add pairs)
   * into one vault push after a short debounce window.
   */
  schedulePushAfterKeyChange(keyName: string, kind: "changed" | "deleted"): void {
    if (this.workspacePaused) return;
    if (this.pushInFlight) {
      this.pushPendingAfterInflight = true;
      return;
    }
    console.log(
      `[VaultSync] Key ${kind}: ${keyName} — scheduling vault sync (${VAULT_PUSH_DEBOUNCE_MS}ms debounce)`,
    );
    if (this.pushDebounceTimer) {
      clearTimeout(this.pushDebounceTimer);
    }
    this.pushDebounceTimer = setTimeout(() => {
      this.pushDebounceTimer = null;
      void this.flushScheduledPush();
    }, VAULT_PUSH_DEBOUNCE_MS);
  }

  private async flushScheduledPush(): Promise<void> {
    await this.enqueuePush();
  }

  /**
   * Notify that a key was added or updated. Triggers a debounced full push.
   */
  /**
   * Push now, skipping the debounce. A platform sign-in just finished and a web
   * page (apps.papr.ai setup screen) is waiting for those cookies in the cloud vault.
   */
  pushSoon(reason: string): void {
    if (this.workspacePaused) return;
    if (this.pushDebounceTimer) {
      clearTimeout(this.pushDebounceTimer);
      this.pushDebounceTimer = null;
    }
    if (this.pushInFlight) {
      this.pushPendingAfterInflight = true;
      return;
    }
    console.log(`[VaultSync] ${reason} — pushing to cloud vault now`);
    void this.enqueuePush();
  }

  async onKeyChanged(keyName: string): Promise<void> {
    this.schedulePushAfterKeyChange(keyName, "changed");
  }

  /**
   * Notify that a key was deleted locally — remove the canonical cloud secret.
   */
  async onKeyDeleted(
    keyName: string,
    opts?: { targetOrgId?: string },
  ): Promise<void> {
    await this.syncKeyVaultChange({
      name: keyName,
      mode: "delete",
      targetOrgId: opts?.targetOrgId,
    });
  }
}

/** Keys from the cloud that this device does not have yet (case-insensitive, deduped). */
export function selectKeysToRestore<T extends { name: string; value: string }>(
  keys: readonly T[],
  localUpperNames: ReadonlySet<string>,
): T[] {
  const seen = new Set(localUpperNames);
  const out: T[] = [];
  for (const key of keys) {
    const upper = key.name?.trim().toUpperCase();
    if (!upper || !key.value || seen.has(upper)) continue;
    seen.add(upper);
    out.push(key);
  }
  return out;
}

/** Write restored keys as the user's own (editable) keys in the active org. */
export async function restoreOwnKeys(
  customKeys: Pick<ReturnType<typeof getCustomKeysService>, "addKey">,
  keys: readonly VaultPullOwnKeyResponse[],
): Promise<string[]> {
  const restored: string[] = [];
  for (const key of keys) {
    const members = key.shareScope === "members" ? (key.allowedUserIds ?? []).filter(Boolean) : [];
    // A members key with nobody left on it can't be pushed back as members.
    const audience = key.shareScope === "members" && members.length === 0 ? "user" : key.shareScope;
    try {
      await customKeys.addKey({
        name: key.name,
        value: key.value,
        permission: mapCloudVaultPermission(key.permission),
        ...(key.penAccess ? { penAccess: key.penAccess } : {}),
        clientAccess: key.clientAccess ?? "server",
        vaultAudience: audience,
        ...(members.length ? { vaultAudienceMemberIds: members } : {}),
        source: "manual",
      });
      restored.push(key.name);
    } catch (err) {
      console.warn("[VaultSync] Could not restore one key:", (err as Error).message);
    }
  }
  return restored;
}

// ── Singleton ──────────────────────────────────────────────────────────────

let instance: VaultSyncService | null = null;

export function getVaultSyncService(): VaultSyncService | null {
  return instance;
}

export async function initializeVaultSyncService(opts?: {
  gatewayPort?: number;
}): Promise<VaultSyncService> {
  if (instance) return instance;
  instance = new VaultSyncService(opts);
  await instance.initialize();
  return instance;
}
