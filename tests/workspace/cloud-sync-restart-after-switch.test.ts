/**
 * Sign-in runs a workspace switch that stops Cloud Sync. It must come back even
 * if earlier deferred steps fail, and publishing must not fail while it is down.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => fs.readFileSync(path.join(SRC, p), "utf-8");

describe("Cloud Sync restart after workspace switch", () => {
  const ws = read("src/gateway/services/workspaceSwitchService.ts");
  const maintenance = ws.slice(
    ws.indexOf("function runDeferredWorkspaceSwitchMaintenance"),
  );

  it("does not let a Turso/replica failure skip the Cloud Sync restart", () => {
    const tursoIdx = maintenance.indexOf("refreshTursoForWorkspaceSwitch()");
    const restartIdx = maintenance.indexOf("scheduleCloudSyncRestartAfterSwitch");
    const firstCatch = maintenance.indexOf("catch (error)");
    expect(tursoIdx).toBeGreaterThan(-1);
    expect(firstCatch).toBeGreaterThan(tursoIdx);
    expect(firstCatch).toBeLessThan(restartIdx);
  });

  it("exposes restartCloudSyncNow, which refuses while a switch is active", () => {
    const fn = ws.slice(ws.indexOf("export async function restartCloudSyncNow"));
    expect(fn.slice(0, 300)).toContain("switchStatus.active");
    expect(fn.slice(0, 400)).toContain("restartCloudSyncIfEnabled()");
  });

  it("pushCloudSync starts Cloud Sync instead of failing with the Settings hint", () => {
    const obs = read("src/gateway/services/CloudObservabilityService.ts");
    const fn = obs.slice(obs.indexOf("export async function pushCloudSync"));
    expect(fn.slice(0, 1800)).toContain("restartCloudSyncNow");
    expect(obs).not.toContain("Cloud sync not initialized. Enable Cloud Sync in Settings.");
  });
});
