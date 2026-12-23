/**
 * Desktop workspace switch — re-point PAPR_HOME / PAPR_USER_DATA and reload services.
 */

import {
  paprApiKeyMatchesNamespaceBound,
  requirePaprApiKeyForWorkspaceSwitch,
  WorkspaceSwitchApiKeyError,
} from "../../core/utils/paprApiKey.js";

export { WorkspaceSwitchApiKeyError };
import {
  applyActiveWorkspaceEnv,
  ensureWorkspaceLayout,
  readActiveWorkspacePointer,
  type ActiveWorkspacePointer,
} from "../../core/utils/paprWorkspace.js";
import { getPaprApiKey, clearKeyCache } from "../utils/keyResolver.js";
import {
  initializeAppService,
  resetAppServiceForWorkspaceSwitch,
} from "./AppService.js";
import {
  initializeJobsService,
  getJobsService,
  resetJobsServiceSingletonForTests,
} from "./JobsService.js";
import {
  initializeAgentService,
  resetAgentServiceSingletonForTests,
} from "./AgentService.js";
import { resetStorageManagerSingleton } from "./StorageManager.js";
import { resetAppStateStorageSingleton } from "./storage/AppStateStorage.js";
import { discardDeferredTabSave } from "./storage/deferredTabSave.js";
import { refreshToolResultTruncationSettings } from "./agent/toolResultTruncationSettings.js";
import { getAgentStreamRegistry } from "./AgentStreamRegistry.js";
import { getAgentService } from "./AgentService.js";
import { resetDbRouterTursoCache } from "./appRuntime/DbRouter.js";
import { invalidatePaprUserIdCache } from "../utils/paprUserId.js";
import {
  getCloudSyncService,
  initializeCloudSyncService,
  resetCloudSyncServiceForWorkspaceSwitch,
} from "./CloudSyncService.js";
import { bumpWorkspaceWriteGeneration } from "./workspaceWriteGuard.js";
import {
  initializePlanService,
  resetPlanServiceForWorkspaceSwitch,
} from "./PlanService.js";
import { resetNoticeServiceForWorkspaceSwitch } from "./notifications/NoticeService.js";
import {
  initializeSkillService,
  resetSkillServiceForWorkspaceSwitch,
} from "./SkillService.js";
import {
  getWorkspaceService,
  initializeWorkspaceService,
  resetWorkspaceServiceForWorkspaceSwitch,
} from "./WorkspaceService.js";
import {
  initializeSubAgentService,
  resetSubAgentServiceForWorkspaceSwitch,
} from "./SubAgentService.js";
import {
  initializeDocumentService,
  resetDocumentServiceForWorkspaceSwitch,
} from "./DocumentService.js";
import {
  initializeDatabaseRegistry,
  resetDatabaseRegistryForWorkspaceSwitch,
} from "./DatabaseRegistryService.js";
import { resetJobRunHistoryForWorkspaceSwitch } from "./jobs/JobRunHistory.js";
import { resetCodeIndexingForWorkspaceSwitch } from "./CodeIndexingService.js";
import { resetToolCaptureLedgerForWorkspaceSwitch } from "./toolCapture/ToolCaptureLedger.js";
import { broadcast } from "../websocket/index.js";
import { getCustomKeysService } from "./CustomKeysService.js";
import { getTursoSyncBridge } from "./TursoSyncBridge.js";
import { getVaultSyncService } from "./VaultSyncService.js";
import { resetCommunityCatalogServiceForWorkspaceSwitch } from "./CommunityCatalogService.js";
import { clearPaprSignInRequired } from "../utils/paprApiKeyRefresh.js";

export interface SwitchWorkspaceInput {
  organizationId: string;
  namespaceId: string;
  organizationName?: string;
  namespaceName?: string;
  paprApiKey?: string;
  /** Skip misplaced-target relocation (cloud ephemeral runs). */
  skipLegacyMigration?: boolean;
  /** Run path repair after consent migration, before app watchers restart. */
  runPostMigrationPathRepair?: boolean;
}

export type WorkspaceSwitchPhase =
  | "idle"
  | "preparing"
  | "core"
  | "artifacts"
  | "services"
  | "deferred"
  | "complete"
  | "error";

export interface WorkspaceSwitchStatus {
  active: boolean;
  phase: WorkspaceSwitchPhase;
  organizationId?: string;
  namespaceId?: string;
  error?: string;
  startedAt?: number;
}

export interface SwitchWorkspaceResult {
  success: true;
  pointer: ActiveWorkspacePointer;
  /** `switching` = accepted; heavy reinit continues in background. */
  status: "switching" | "ready";
}

let switchGeneration = 0;
let switchStatus: WorkspaceSwitchStatus = { active: false, phase: "idle" };
/** Keeps /health in "switching" while deferred cloud/vault work catches up (supervisor grace). */
let postSwitchMaintenanceUntil = 0;

const POST_SWITCH_HEALTH_GRACE_MS = 90_000;
/** Delay cloud git push backlog after namespace switch so /health stays responsive. */
const POST_SWITCH_CLOUD_SYNC_DEFER_MS = 60_000;

function isSwitchGenerationStale(generation: number): boolean {
  return generation !== switchGeneration;
}

function setSwitchStatus(patch: Partial<WorkspaceSwitchStatus>): void {
  switchStatus = { ...switchStatus, ...patch };
}

export function getWorkspaceSwitchStatus(): WorkspaceSwitchStatus {
  return { ...switchStatus };
}

/** Health endpoint uses this to avoid supervisor SIGKILL during background switch. */
export function getWorkspaceSwitchHealthStatus(): "ok" | "switching" {
  if (switchStatus.active) {
    return "switching";
  }
  if (Date.now() < postSwitchMaintenanceUntil) {
    return "switching";
  }
  return "ok";
}

/** @internal test hook */
export function resetPostSwitchMaintenanceGraceForTests(): void {
  postSwitchMaintenanceUntil = 0;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function activateWorkspacePointer(
  input: SwitchWorkspaceInput,
): Promise<ActiveWorkspacePointer> {
  const pointer = await ensureWorkspaceLayout(input);
  applyActiveWorkspaceEnv(pointer);
  return pointer;
}

/** Cancel in-flight streams quickly — must stay fast enough for /health to respond. */
async function cancelActiveAgentStreamsQuick(): Promise<void> {
  try {
    await getAgentStreamRegistry().cancelAllRunningStreams(
      "Workspace switch — stream aborted",
    );
  } catch (error) {
    console.warn(
      "[WorkspaceSwitch] Failed to cancel active streams:",
      error instanceof Error ? error.message : error,
    );
  }
}

async function abortAllActiveAgentStreams(): Promise<void> {
  await cancelActiveAgentStreamsQuick();
  try {
    await getAgentService().shutdown();
    console.log("[WorkspaceSwitch] Aborted active agent streams before switch");
  } catch (error) {
    console.warn(
      "[WorkspaceSwitch] Failed to abort active streams:",
      error instanceof Error ? error.message : error,
    );
  }
}

async function resetPathBoundSingletons(): Promise<void> {
  const {
    captureWatcherResourceSnapshot,
    logWatcherResourceSnapshot,
    warnIfWatchersLeaked,
  } = await import("./watcherResourceAudit.js");

  const watchersBefore = captureWatcherResourceSnapshot();
  logWatcherResourceSnapshot("watchers before reset", watchersBefore);

  await abortAllActiveAgentStreams();
  await yieldEventLoop();
  await pauseWorkspaceSwitchWriters();

  const { clearWikiHomeRemoteCache } = await import(
    "./KnowledgeGraphWikiService.js"
  );
  clearWikiHomeRemoteCache();
  const { clearMemoryPreviewCache } = await import("./MemoryPreviewCache.js");
  await clearMemoryPreviewCache();
  const { clearGatewayDeferredBootState } = await import(
    "./gatewayDeferredBootState.js"
  );
  await clearGatewayDeferredBootState();

  resetCommunityCatalogServiceForWorkspaceSwitch();
  resetPlanServiceForWorkspaceSwitch();
  resetNoticeServiceForWorkspaceSwitch();
  await import("./focusCloud/focusCloudSync.js").then((m) => m.resetFocusCloudSyncForWorkspaceSwitch()).catch(() => undefined);
  await import("./notifications/noticeCloudSync.js").then((m) => m.resetNoticeCloudSyncForWorkspaceSwitch()).catch(() => undefined);
  await import("./notifications/settleProposalNotices.js").then((m) => m.resetProposalSettleThrottle()).catch(() => undefined);
  await import("./focusDb.js").then((m) => m.resetFocusDbForWorkspaceSwitch()).catch(() => undefined);
  resetSkillServiceForWorkspaceSwitch();
  resetWorkspaceServiceForWorkspaceSwitch();
  resetSubAgentServiceForWorkspaceSwitch();
  resetDocumentServiceForWorkspaceSwitch();
  resetDatabaseRegistryForWorkspaceSwitch();
  resetJobRunHistoryForWorkspaceSwitch();
  const { invalidateAppDataSourcesConfigCache } = await import(
    "./appDataSourcesResolvedCache.js"
  );
  invalidateAppDataSourcesConfigCache();
  await yieldEventLoop();

  await resetCodeIndexingForWorkspaceSwitch();
  resetToolCaptureLedgerForWorkspaceSwitch();
  await yieldEventLoop();

  resetJobsServiceSingletonForTests();
  await resetAppServiceForWorkspaceSwitch();
  await yieldEventLoop();

  const watchersAfter = captureWatcherResourceSnapshot();
  logWatcherResourceSnapshot("watchers after reset", watchersAfter);
  warnIfWatchersLeaked(watchersBefore, watchersAfter);

  resetAgentServiceSingletonForTests();
  await resetStorageManagerSingleton();
  discardDeferredTabSave("path-bound singleton reset");
  resetAppStateStorageSingleton();
  await yieldEventLoop();
}

async function initializePathBoundServices(): Promise<void> {
  await initializeWorkspaceService();
  // Built-in agent jobs are scoped to the active namespace's jobs.json.
  await getWorkspaceService().ensureSleepJob();
  await getWorkspaceService().ensureWikiWriterJob();
  await initializeDocumentService();
  await initializeSkillService();
  await initializeSubAgentService();
  await initializePlanService();
  await initializeDatabaseRegistry();
}

async function runPostMigrationPathRepairIfNeeded(input?: {
  runPostMigrationPathRepair?: boolean;
  scopePaprHome?: string;
}): Promise<void> {
  if (!input?.runPostMigrationPathRepair) {
    return;
  }
  const { runPostMigrationPathRepair, formatPostMigrationRepairSummary } =
    await import("./postMigrationPathRepair.js");
  const repairResult = await runPostMigrationPathRepair({
    dryRun: false,
    includeApps: true,
    delayMs: 0,
    scopePaprHome: input.scopePaprHome,
  });
  console.log(
    "[WorkspaceSwitch] Post-migration path repair:",
    formatPostMigrationRepairSummary(repairResult),
  );
}

/** Phased init after pointer reset — yields between phases so /health stays responsive. */
async function initializeWorkspaceServicesPhased(input?: {
  paprApiKey?: string;
  userDataPath?: string;
  runPostMigrationPathRepair?: boolean;
  scopePaprHome?: string;
  onPhase?: (phase: WorkspaceSwitchPhase) => void;
  isStale?: () => boolean;
}): Promise<void> {
  if (input?.isStale?.()) {
    return;
  }

  await runPostMigrationPathRepairIfNeeded(input);
  await yieldEventLoop();
  if (input?.isStale?.()) {
    return;
  }

  const paprApiKey = input?.paprApiKey ?? (await getPaprApiKey()) ?? undefined;

  input?.onPhase?.("core");
  await initializeAgentService({
    mode: paprApiKey ? "hybrid" : "local",
    paprApiKey,
    userDataPath: input?.userDataPath,
    openaiApiKey: undefined,
  });
  if (input?.isStale?.()) {
    return;
  }
  broadcast({ type: "workspace:switch-phase", data: { phase: "core" } });
  await yieldEventLoop();
  if (input?.isStale?.()) {
    return;
  }

  input?.onPhase?.("artifacts");
  await Promise.all([initializeAppService(), initializeDocumentService()]);
  if (input?.isStale?.()) {
    return;
  }
  broadcast({ type: "workspace:switch-phase", data: { phase: "artifacts" } });
  await yieldEventLoop();
  if (input?.isStale?.()) {
    return;
  }

  input?.onPhase?.("services");
  await initializeJobsService();
  await getJobsService().waitForStartupMaintenance();
  await initializePathBoundServices();
  if (input?.isStale?.()) {
    return;
  }
  broadcast({ type: "workspace:switch-phase", data: { phase: "services" } });
  await yieldEventLoop();

  const truncationSettings = await refreshToolResultTruncationSettings();
  await (await import("./experimentSettings.js")).refreshExperimentSettings();
  console.log(
    `[WorkspaceSwitch] Tool truncation loaded from ${process.env.PAPR_HOME ?? "Papr"}/data/settings.json` +
      (truncationSettings.disableAllTruncation ? " (truncation disabled)" : ""),
  );
}

/** Full reset + reinit (tests, migration flows that need synchronous completion). */
export async function reinitializeWorkspaceServices(input?: {
  paprApiKey?: string;
  userDataPath?: string;
  runPostMigrationPathRepair?: boolean;
  scopePaprHome?: string;
  onPhase?: (phase: WorkspaceSwitchPhase) => void;
}): Promise<void> {
  await resetPathBoundSingletons();
  await yieldEventLoop();
  await initializeWorkspaceServicesPhased(input);
}

async function restartCloudSyncIfEnabled(): Promise<void> {
  if (process.env.CLOUD_SYNC_ENABLED === "false") {
    return;
  }
  if (getCloudSyncService()) {
    return;
  }
  const cloudSync = initializeCloudSyncService();
  cloudSync.deferQueueProcessingUntil(Date.now() + POST_SWITCH_CLOUD_SYNC_DEFER_MS);
  const { ensureTursoSyncBridge } = await import("./TursoSyncBridge.js");
  ensureTursoSyncBridge();
  await cloudSync.initialize();
}

/**
 * Start Cloud Sync now when a workspace switch (every sign-in) tore it down and
 * the deferred restart (30s + interactive quiet) has not run yet. A user asking
 * to publish is the reason to start it, so don't make them wait out the delay.
 * Returns false while a switch is still in flight or when Cloud Sync is off.
 */
export async function restartCloudSyncNow(): Promise<boolean> {
  if (switchStatus.active) return false;
  await restartCloudSyncIfEnabled();
  return getCloudSyncService() !== null;
}

/** Match cold-start deferral (30s + interactive quiet) instead of init during switch UI load. */
async function scheduleCloudSyncRestartAfterSwitch(generation: number): Promise<void> {
  const delayMs = Number(process.env.CLOUD_SYNC_STARTUP_DELAY_MS ?? "30000");
  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  const { waitForInteractiveQuietBeforeBackgroundWork } = await import(
    "./gatewayInteractivePriority.js"
  );
  await waitForInteractiveQuietBeforeBackgroundWork("CloudSync.postSwitch");
  if (isSwitchGenerationStale(generation)) return;
  await restartCloudSyncIfEnabled();
}

/** Stop path-bound writers before PAPR_HOME changes (avoids cross-workspace leaks). */
async function pauseWorkspaceSwitchWriters(): Promise<void> {
  const { stopTursoLinkedDbWatcher } = await import("./TursoLinkedDbWatcher.js");
  await stopTursoLinkedDbWatcher();

  const { getJobsScheduler } = await import("./JobsScheduler.js");
  getJobsScheduler().stop();

  if (getCloudSyncService()) {
    await resetCloudSyncServiceForWorkspaceSwitch();
  } else {
    const { resetSyncCoordinatorForWorkspaceSwitch } = await import(
      "./cloudSync/SyncCoordinator.js"
    );
    await resetSyncCoordinatorForWorkspaceSwitch();
  }

  const { cancelAllScheduledTursoPushes } = await import("./tursoPushScheduler.js");
  cancelAllScheduledTursoPushes();

  const { cancelAllScheduledTursoReplicaPushes } = await import(
    "./tursoReplica/tursoReplicaPushScheduler.js"
  );
  cancelAllScheduledTursoReplicaPushes("workspace switch");

  const { drainTursoReplicaConnections } = await import(
    "./tursoReplica/TursoReplicaService.js"
  );
  await drainTursoReplicaConnections("workspace switch");

  try {
    const { closeRealChromePlatformSession } = await import(
      "./platforms/platformAgentBrowser.js"
    );
    await closeRealChromePlatformSession();
  } catch (error) {
    console.warn(
      "[WorkspaceSwitch] Real Chrome session cleanup failed:",
      error instanceof Error ? error.message : error,
    );
  }

  const { resetCloudAppPublishServiceForWorkspaceSwitch } = await import(
    "./CloudAppPublishService.js"
  );
  resetCloudAppPublishServiceForWorkspaceSwitch();
}

const WORKSPACE_SWITCH_JOB_STOP_REASON =
  "Job stopped — workspace switch in progress";

/** Stop in-flight jobs while the active workspace pointer still targets the outgoing namespace. */
async function stopActiveJobsBeforeWorkspaceSwitch(): Promise<void> {
  const { getJobsService } = await import("./JobsService.js");
  const jobsService = getJobsService();
  const active = jobsService.listActiveJobs();
  if (active.length === 0) {
    return;
  }

  console.log(
    `[WorkspaceSwitch] Stopping ${active.length} active job(s) before switch`,
  );
  await jobsService.stopAllJobs(WORKSPACE_SWITCH_JOB_STOP_REASON);
}

async function refreshTursoForWorkspaceSwitch(): Promise<void> {
  if (process.env.TURSO_SYNC_ENABLED === "false") {
    return;
  }

  const bridge = getTursoSyncBridge();
  if (!bridge) {
    return;
  }

  // In-memory only. Persisted tokens are keyed by org/namespace/user, so the
  // new workspace can never read the old one's — no need to delete them.
  bridge.invalidateCredentialsCache();
  bridge.invalidateLinkedSourcesCache();
  resetDbRouterTursoCache();

  try {
    const { refreshTursoLinkedDbWatcher } = await import(
      "./TursoLinkedDbWatcher.js"
    );
    await refreshTursoLinkedDbWatcher();
    console.log("[WorkspaceSwitch] Turso linked-db watcher refreshed");
  } catch (err) {
    console.warn(
      "[WorkspaceSwitch] Turso watcher refresh failed:",
      (err as Error).message.slice(0, 120),
    );
  }
}

async function refreshVaultForWorkspaceSwitch(): Promise<void> {
  const vault = getVaultSyncService();
  if (!vault) {
    return;
  }

  vault.syncForWorkspaceSwitch();
  console.log("[WorkspaceSwitch] Vault re-sync scheduled for active workspace");
}

/** Last key fully applied (storage + agent reinit) in this gateway process. */
let lastAppliedPaprApiKey: string | null = null;

/** Test hook. */
export function resetLastAppliedPaprApiKeyForTests(): void {
  lastAppliedPaprApiKey = null;
}

/** Update Papr API key in gateway env/cache and reinitialize memory storage. */
export async function applyGatewayPaprApiKey(apiKey: string): Promise<void> {
  const pointer = readActiveWorkspacePointer();
  if (
    pointer &&
    !paprApiKeyMatchesNamespaceBound(
      apiKey,
      pointer.organizationId,
      pointer.namespaceId,
    )
  ) {
    throw new WorkspaceSwitchApiKeyError(
      "Papr API key does not match the active workspace organization/namespace",
    );
  }

  // Startup and every login sync re-send the same key. Re-applying it changes
  // nothing, but used to abort agent streams, rebuild storage + agent service
  // and wipe every cached Turso token (~80 x 40s refetches per launch).
  // The workspace-match check above still runs on every call.
  // Compare against the key last APPLIED in this process, not env: the gateway
  // boots in local mode even when PAPR_API_KEY is in env, and the first apply
  // is what upgrades storage/agent to hybrid.
  if (lastAppliedPaprApiKey && lastAppliedPaprApiKey === apiKey.trim()) {
    clearKeyCache("PAPR_API_KEY");
    invalidatePaprUserIdCache();
    return;
  }

  // Stop in-flight streams before closing SQLite — otherwise checkpoint timers on
  // the old AgentService instance keep writing to a disposed StorageManager.
  await abortAllActiveAgentStreams();

  process.env.PAPR_API_KEY = apiKey;
  clearPaprSignInRequired();
  clearKeyCache("PAPR_API_KEY");
  invalidatePaprUserIdCache();
  getCustomKeysService().invalidateCache();
  await import("./CloudAppPublishService.js").then((m) => m.invalidatePublishStatusCache()).catch(() => undefined);

  // Key rotated within the same workspace. Turso tokens belong to databases,
  // not to the API key, and are keyed by org/namespace/user — keep them.
  // Clear only the in-memory map so the next read re-checks identity.
  const bridge = getTursoSyncBridge();
  if (bridge) {
    bridge.invalidateCredentialsCache();
  }

  await resetStorageManagerSingleton();
  resetAgentServiceSingletonForTests();
  await initializeAgentService({
    mode: "hybrid",
    paprApiKey: apiKey,
  });
  lastAppliedPaprApiKey = apiKey.trim();

  const { ensureIndexingStarted } = await import("./CodeIndexingService.js");
  void ensureIndexingStarted(apiKey).catch((error: unknown) => {
    console.warn(
      "[WorkspaceSwitch] Code indexing restart after API key update failed:",
      error instanceof Error ? error.message : error,
    );
  });
}

async function finishWorkspaceSwitchInBackground(
  input: SwitchWorkspaceInput,
  pointer: ActiveWorkspacePointer,
  generation: number,
  readinessGeneration: number,
): Promise<void> {
  try {
    if (isSwitchGenerationStale(generation)) {
      return;
    }

    await resetPathBoundSingletons();
    if (isSwitchGenerationStale(generation)) {
      return;
    }

    await initializeWorkspaceServicesPhased({
      paprApiKey: input.paprApiKey,
      runPostMigrationPathRepair: input.runPostMigrationPathRepair,
      scopePaprHome: input.runPostMigrationPathRepair ? pointer.paprHome : undefined,
      isStale: () => isSwitchGenerationStale(generation),
      onPhase: (phase) => {
        if (isSwitchGenerationStale(generation)) {
          return;
        }
        setSwitchStatus({ phase });
      },
    });
    if (isSwitchGenerationStale(generation)) {
      return;
    }

    getCustomKeysService().invalidateCache();

    const { getJobsScheduler } = await import("./JobsScheduler.js");
    getJobsScheduler().start();

    broadcast({ type: "app:list-updated" });

    setSwitchStatus({ active: false, phase: "complete" });

    const { releaseWorkspaceReadinessBarrier } = await import(
      "./workspaceReadiness.js"
    );
    releaseWorkspaceReadinessBarrier(
      `switch complete org=${pointer.organizationId} ns=${pointer.namespaceId}`,
      readinessGeneration,
    );

    broadcast({ type: "workspace:switch-complete", data: { pointer } });
    // Sign-in lands here with a fresh key: lift "Sign in to Papr again" (in the
    // new workspace's notices table, so after services re-initialized).
    if (input.paprApiKey?.trim()) clearPaprSignInRequired();
    console.log(
      `[WorkspaceSwitch] Background switch complete: org=${pointer.organizationId} ns=${pointer.namespaceId}`,
    );

    runDeferredWorkspaceSwitchMaintenance(pointer, generation);
  } catch (error) {
    if (isSwitchGenerationStale(generation)) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error("[WorkspaceSwitch] Background switch failed:", message);
    setSwitchStatus({ active: false, phase: "error", error: message });

    const { releaseWorkspaceReadinessBarrier } = await import(
      "./workspaceReadiness.js"
    );
    releaseWorkspaceReadinessBarrier("switch failed", readinessGeneration);

    broadcast({ type: "workspace:switch-error", data: { error: message } });
  }
}

export async function switchActiveWorkspace(
  input: SwitchWorkspaceInput,
): Promise<SwitchWorkspaceResult> {
  const generation = ++switchGeneration;
  const superseding = switchStatus.active;

  if (superseding) {
    console.log(
      `[WorkspaceSwitch] Superseding in-flight switch → org=${input.organizationId} ns=${input.namespaceId}`,
    );
  }

  setSwitchStatus({
    active: true,
    phase: "preparing",
    organizationId: input.organizationId,
    namespaceId: input.namespaceId,
    error: undefined,
    startedAt: Date.now(),
  });

  const { beginWorkspaceReadinessBarrier } = await import(
    "./workspaceReadiness.js"
  );
  const readinessGeneration = beginWorkspaceReadinessBarrier(
    `switch org=${input.organizationId} ns=${input.namespaceId}`,
  );

  try {
    const paprApiKey = requirePaprApiKeyForWorkspaceSwitch(
      input.paprApiKey,
      input.organizationId,
      input.namespaceId,
    );
    input = { ...input, paprApiKey };

    await cancelActiveAgentStreamsQuick();
    await stopActiveJobsBeforeWorkspaceSwitch();
    bumpWorkspaceWriteGeneration("workspace switch started");
    discardDeferredTabSave("workspace switch started");
    await getVaultSyncService()?.beginWorkspaceSwitch();
    await pauseWorkspaceSwitchWriters();
    const pointer = await activateWorkspacePointer(input);

    if (process.env.TURSO_SYNC_ENABLED !== "false") {
      const { getPaprRoot } = await import("../../core/utils/paprRoot.js");
      const { pruneTursoSyncStateForWorkspace } = await import(
        "./tursoSyncState.js"
      );
      const pruned = pruneTursoSyncStateForWorkspace(getPaprRoot());
      if (pruned > 0) {
        console.log(
          `[WorkspaceSwitch] Pruned ${pruned} stale Turso sync-state row(s) for active workspace`,
        );
      }
    }

    // Drop tab churn from the leaving org; renderer already flushed via sync save.
    discardDeferredTabSave("workspace switch pointer activated");
    resetAppStateStorageSingleton();
    process.env.PAPR_API_KEY = paprApiKey;
    clearKeyCache("PAPR_API_KEY");
    invalidatePaprUserIdCache();
    // Publish status is per org: a cached "not published" from the old org
    // made live apps show as Draft after switching.
    await import("./CloudAppPublishService.js").then((m) => m.invalidatePublishStatusCache()).catch(() => undefined);

    broadcast({
      type: "workspace:switch-started",
      data: {
        organizationId: input.organizationId,
        namespaceId: input.namespaceId,
      },
    });

    void finishWorkspaceSwitchInBackground(
      input,
      pointer,
      generation,
      readinessGeneration,
    );

    return { success: true, pointer, status: "switching" };
  } catch (error) {
    if (generation === switchGeneration) {
      setSwitchStatus({ active: false, phase: "error" });
      const { releaseWorkspaceReadinessBarrier } = await import(
        "./workspaceReadiness.js"
      );
      releaseWorkspaceReadinessBarrier("switch aborted", readinessGeneration);
    }
    throw error;
  }
}

/** Cloud sync, Turso, and vault — not required before UI can use the new workspace. */
function runDeferredWorkspaceSwitchMaintenance(pointer: ActiveWorkspacePointer, generation: number): void {
  postSwitchMaintenanceUntil = Date.now() + POST_SWITCH_HEALTH_GRACE_MS;

  void (async () => {
    try {
      if (isSwitchGenerationStale(generation)) return;
      // A failure here must not skip the Cloud Sync restart below: the switch
      // tore Cloud Sync down, and nothing else brings it back until app restart.
      try {
        await refreshTursoForWorkspaceSwitch();

        const { rebootstrapPendingPortableReplicas } = await import(
          "./tursoReplica/portableReplicaBootstrap.js"
        );
        const replicaBootstrap = await rebootstrapPendingPortableReplicas();
        if (replicaBootstrap.attempted > 0) {
          console.log(
            `[WorkspaceSwitch] Portable replica bootstrap: ${replicaBootstrap.succeeded}/${replicaBootstrap.attempted} succeeded` +
              (replicaBootstrap.failed.length > 0
                ? ` (${replicaBootstrap.failed.length} failed)`
                : ""),
          );
        }
      } catch (error) {
        console.warn(
          "[WorkspaceSwitch] Turso/replica refresh failed (continuing to Cloud Sync restart):",
          error instanceof Error ? error.message : error,
        );
      }

      if (isSwitchGenerationStale(generation)) return;
      try {
        await scheduleCloudSyncRestartAfterSwitch(generation);
      } catch (error) {
        console.warn(
          "[WorkspaceSwitch] Cloud Sync restart failed:",
          error instanceof Error ? error.message : error,
        );
      }
      if (isSwitchGenerationStale(generation)) return;
      await refreshVaultForWorkspaceSwitch();

      const runningSync = getCloudSyncService();
      console.log(
        `[WorkspaceSwitch] Deferred maintenance complete: org=${pointer.organizationId} ns=${pointer.namespaceId} home=${pointer.paprHome}` +
          (runningSync ? " (cloud sync restarted)" : "") +
          (getTursoSyncBridge() ? " (turso refreshed)" : "") +
          (getVaultSyncService() ? " (vault re-synced)" : ""),
      );
    } catch (error) {
      console.warn(
        "[WorkspaceSwitch] Deferred maintenance failed:",
        error instanceof Error ? error.message : error,
      );
    }
  })();
}
