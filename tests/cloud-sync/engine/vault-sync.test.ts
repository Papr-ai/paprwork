/**
 * Vault Sync Tests — Milestone 1C client
 *
 * Tests: VaultSyncService structure, CustomKeysService change listener,
 * gateway wiring, and API endpoint configuration.
 */

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";

const SRC = process.cwd();

describe("VaultSyncService", () => {
  it("exports VaultSyncService class", async () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("export class VaultSyncService");
  });

  it("exports singleton getter and initializer", async () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("export function getVaultSyncService");
    expect(content).toContain("export async function initializeVaultSyncService");
  });

  it("has pushAllKeys method that calls /api/cloud/vault/sync", () => {
    const pushContent = fs.readFileSync(
      path.join(SRC, "src/gateway/services/vaultSyncBackgroundPush.ts"),
      "utf-8",
    );
    const vaultContent = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(vaultContent).toContain("async pushAllKeys()");
    expect(pushContent).toContain("/api/cloud/vault/sync");
  });

  it("has pullKeys method that restores own keys via /api/cloud/vault/pull-own", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toMatch(/async pullKeys\(/);
    expect(content).toContain("/api/cloud/vault/pull-own");
    expect(content).toContain("excludeNames: localNames");
  });

  it("has onKeyChanged and onKeyDeleted handlers", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("async onKeyChanged(keyName: string)");
    expect(content).toContain("async onKeyDeleted(");
    expect(content).toContain("syncKeyVaultChange");
  });

  it("has syncKeyVaultChange and deleteKeyByName for owner revoke", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("async syncKeyVaultChange(");
    expect(content).toContain("async deleteKeyByName(");
    expect(content).toContain("/api/cloud/vault/delete");
    expect(content).not.toContain("vaultAudiencePaths");
  });

  it("initialize calls coalesced runFullSync", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    const initBlock = content.slice(
      content.indexOf("async initialize()"),
      content.indexOf("async runFullSync()"),
    );
    expect(initBlock).toContain("await this.runFullSync()");
  });

  it("coalesces push and full sync (runFullSync, enqueuePush)", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("async runFullSync()");
    expect(content).toContain("enqueuePush()");
    expect(content).toContain("waitForGatewayRoutesReady");
    expect(content).toContain("scheduleDebouncedPushAll");
  });

  it("full sync waits routes once, pushes, restores own keys, then pulls shared", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    const block = content.slice(
      content.indexOf("private async runFullSyncOnce"),
      content.indexOf("private async ensureGatewayRoutesReady"),
    );
    const pushIdx = block.indexOf("vault:push");
    const restoreIdx = block.indexOf("vault:restore-own-keys");
    const sharedIdx = block.indexOf("vault:pull-shared-keys");
    expect(pushIdx).toBeGreaterThan(-1);
    expect(restoreIdx).toBeGreaterThan(pushIdx);
    // Not in parallel: the shared write reloads the key file and can drop restored keys.
    expect(sharedIdx).toBeGreaterThan(restoreIdx);
    expect(block).not.toContain("Promise.all");
    expect(block).toContain("vault:restore-own-keys");
    expect(block).toContain("vault:pull-shared-keys");
    expect(block).toContain("skipRoutesReady: true");
  });

  it("builds push payload with bounded parallel key reads", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("mapWithConcurrency");
    expect(content).toContain("VAULT_KEY_READ_CONCURRENCY");
  });

  it("has pullSharedKeys method that calls /api/cloud/vault/pull-shared", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toMatch(/async pullSharedKeys\(/);
    expect(content).toContain("/api/cloud/vault/pull-shared");
  });

  it("pull-shared POST body uses memory server namespace_id field", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    const pullBlock = content.slice(
      content.indexOf("async pullSharedKeys("),
      content.indexOf("async deleteKeyByName("),
    );
    expect(pullBlock).toContain("namespace_id: namespaceId");
    expect(pullBlock).not.toMatch(/mergeCloudActingUserBody\(\{\s*namespaceId\s*\}/);
  });

  it("skips shared mirrors when pushing keys to cloud", () => {
    const vaultContent = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    const mirrorContent = fs.readFileSync(
      path.join(SRC, "src/core/storage/sharedVaultMirror.ts"),
      "utf-8",
    );
    expect(vaultContent).toContain("shouldPushKeyToCloud");
    expect(mirrorContent).toContain('meta.vaultOrigin !== "shared"');
    expect(mirrorContent).toContain('meta.vaultAudience !== "device"');
  });

  it("getState returns vault status", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("getState(): VaultState");
    expect(content).toContain("status: VaultSyncStatus");
    expect(content).toContain("lastSyncAt");
    expect(content).toContain("keyCount");
  });

  it("disables when no PAPR_API_KEY", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain('"disabled"');
    expect(content).toContain("No PAPR_API_KEY");
  });

  it("skips unchanged keys via local fingerprint before HTTP sync", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("filterVaultEntriesNeedingPush");
    expect(content).toContain("markVaultPushFingerprints");
    expect(content).toContain("All keys match last push");
  });

  it("has syncForWorkspaceSwitch for org/namespace changes", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
      "utf-8",
    );
    expect(content).toContain("syncForWorkspaceSwitch(): void");
    expect(content).toContain("Re-syncing vault for workspace switch (background)");
    expect(content).toContain("runFullSync()");
  });
});

describe("CustomKeysService change listener", () => {
  it("has onKeyChange method", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/CustomKeysService.ts"),
      "utf-8",
    );
    expect(content).toContain("onKeyChange(listener: KeyChangeListener)");
  });

  it("fires listeners in invalidateCache", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/CustomKeysService.ts"),
      "utf-8",
    );
    expect(content).toContain("for (const listener of this.changeListeners)");
  });

  it("has changeListeners array", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/CustomKeysService.ts"),
      "utf-8",
    );
    expect(content).toContain("private readonly changeListeners: KeyChangeListener[]");
  });
});

describe("Vault API models alignment", () => {
  const vaultContent = fs.readFileSync(
    path.join(SRC, "src/gateway/services/VaultSyncService.ts"),
    "utf-8",
  );

  it("sends per-key shareScope when pushing", () => {
    expect(vaultContent).toContain("mapCustomKeyMetadataToVaultEntry");
    expect(vaultContent).toContain("shareScope");
    expect(vaultContent).toContain("per-key shareScope");
  });

  it("sends keys array with name and value", () => {
    expect(vaultContent).toContain("name: meta.name");
    expect(vaultContent).toContain("value");
  });

  it("VaultSyncResponse matches server model", () => {
    expect(vaultContent).toContain("synced: number");
    expect(vaultContent).toContain("created: string[]");
    expect(vaultContent).toContain("updated: string[]");
    expect(vaultContent).toContain("deleted: string[]");
    expect(vaultContent).toContain("conflicts?: VaultShareConflict[]");
  });

  it("reconciles share conflicts after push", () => {
    expect(vaultContent).toContain("reconcileShareSyncResult");
    expect(vaultContent).toContain("result.conflicts");
  });

  it("pull-own response carries name, value and share scope", () => {
    expect(vaultContent).toContain("interface VaultPullOwnKeyResponse");
    expect(vaultContent).toContain('shareScope: "user" | "namespace" | "org" | "members"');
  });
});

describe("Workspace switch cloud hooks", () => {
  it("refreshes Turso and vault on workspace switch", () => {
    const content = fs.readFileSync(
      path.join(SRC, "src/gateway/services/workspaceSwitchService.ts"),
      "utf-8",
    );
    expect(content).toContain("refreshTursoForWorkspaceSwitch");
    expect(content).toContain("refreshVaultForWorkspaceSwitch");
    expect(content).toContain("invalidateCredentialsCache");
    expect(content).toContain("refreshTursoLinkedDbWatcher");
    expect(content).toContain("syncForWorkspaceSwitch");
    expect(content).toContain("postSwitchMaintenanceUntil");
    expect(content).toContain("deferQueueProcessingUntil");
  });
});
