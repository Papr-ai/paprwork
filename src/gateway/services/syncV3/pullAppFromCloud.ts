/**
 * Per-app Get updates — pull code from per-app repo + Turso rows from workspace log.
 */

import { clearWriterConflictsForApp } from "./writerConflict.js";
import { reconcileLinkedSourcesFromCloud } from "../tursoSyncSession.js";
import { getCloudSyncService } from "../cloudSync/cloudSyncSingleton.js";
import { getTursoSyncBridge } from "../TursoSyncBridge.js";
import {
  pullAppCodeFromRepo,
  type PullAppCodeFromRepoResult,
  type PullConflictResolution,
  type PullFileResolution,
} from "./pullAppCodeFromRepo.js";
import { applyRegistryMigrationsAfterPull } from "./syncPulledSchemaOwnerMigrations.js";
import { clearPendingAppUpdate, markPendingAppUpdate } from "./appRepoPendingUpdate.js";

export interface PullAppFromCloudResult {
  appId: string;
  code: PullAppCodeFromRepoResult;
  tursoScheduled: boolean;
  turso?: Awaited<ReturnType<typeof reconcileLinkedSourcesFromCloud>>;
  /** Registry migrations applied after code pull (slug:file.sql). */
  registryMigrationsApplied?: string[];
}

function shouldMarkAppCodeBaselineSynced(code: PullAppCodeFromRepoResult): boolean {
  if (code.conflictFiles.length > 0) {
    return false;
  }
  if ((code.keptLocalFiles?.length ?? 0) > 0 || (code.mergedFiles?.length ?? 0) > 0) {
    // Keep mine / merged: local edits still need publishing — don't mark synced.
    return false;
  }
  if (!code.skipped) {
    return true;
  }
  return code.reason === "already at remote head";
}

/** The pull applied the remote head (nothing held back for a decision). */
function pullReachedRemoteHead(code: PullAppCodeFromRepoResult): boolean {
  if (code.heldForConflicts || code.conflictFiles.length > 0) {
    return false;
  }
  return !code.skipped || code.reason === "already at remote head";
}

/** After Get updates, clear stale git fingerprint so sync UI stops showing pending upload. */
function markAppCodeBaselineSynced(appId: string, code: PullAppCodeFromRepoResult): void {
  if (!shouldMarkAppCodeBaselineSynced(code)) {
    return;
  }
  clearPendingAppUpdate(appId);
  // Local now matches the web, so any earlier "Conflict on the web" is resolved.
  clearWriterConflictsForApp(appId);
  const sync = getCloudSyncService();
  if (!sync) {
    return;
  }
  sync.clearManualFlushError(appId);
  sync.markRelativePathSynced(`apps/${appId}`);
}

async function pullAppFromCloudLocked(
  appId: string,
  options: {
    token: string | null;
    waitForTurso?: boolean;
    /** When false, always fetch remote HEAD (manual Get updates). */
    allowRecentSkip?: boolean;
    /**
     * Manual Get updates: ignore stale git/db flush flags only after writer HEAD
     * is confirmed ahead of local ack. Per-file merge still conflicts on edits.
     */
    preferCloudOverLocal?: boolean;
    /** Conflict handling — default "hold" (all-or-nothing). */
    resolution?: PullConflictResolution;
    /** Per-file Mine / Theirs for overlapping files. */
    fileResolutions?: Record<string, PullFileResolution>;
    /** Report what Get updates would do; write nothing, pull no rows. */
    dryRun?: boolean;
    /** The user confirmed an update that removes many files. */
    confirmDeletes?: boolean;
    /** User-initiated: take jobs new to this computer (they arrive paused). */
    adoptNewJobs?: boolean;
  },
): Promise<PullAppFromCloudResult> {
  const code = await pullAppCodeFromRepo(appId, {
    token: options.token,
    allowRecentSkip: options.allowRecentSkip,
    preferCloudOverLocal: options.preferCloudOverLocal,
    resolution: options.resolution,
    fileResolutions: options.fileResolutions,
    dryRun: options.dryRun,
    confirmDeletes: options.confirmDeletes,
    adoptNewJobs: options.adoptNewJobs,
  });
  if (options.dryRun) {
    return { appId, code, tursoScheduled: false };
  }

  if (pullReachedRemoteHead(code)) {
    // The waiting update is now in local code. Clear it whether or not the
    // pull merged or kept files: those still need publishing, but they are no
    // longer an update waiting on the web.
    clearPendingAppUpdate(appId);
  }
  if (code.heldForConflicts && code.commitSha) {
    // Surface on the share bar chip + get_cloud_sync_status; waits for a choice.
    markPendingAppUpdate(
      {
        appId,
        commitSha: code.commitSha,
        reason: "conflicts with your edits",
        conflictFiles: code.conflictFiles,
      },
      async () => false,
    );
  }

  let registryMigrationsApplied: string[] | undefined;
  if (!code.skipped && code.conflictFiles.length === 0) {
    try {
      registryMigrationsApplied = await applyRegistryMigrationsAfterPull(appId);
      if (registryMigrationsApplied.length > 0) {
        console.log(
          `[PullAppFromCloud] ${appId}: applied registry migrations: ${registryMigrationsApplied.join(", ")}`,
        );
      }
    } catch (error) {
      console.warn(
        `[PullAppFromCloud] ${appId}: registry migration apply failed:`,
        (error as Error).message,
      );
    }
  }

  const bridge = getTursoSyncBridge();
  if (!bridge?.enabled) {
    markAppCodeBaselineSynced(appId, code);
    return { appId, code, tursoScheduled: false, registryMigrationsApplied };
  }

  if (options.waitForTurso) {
    const turso = await reconcileLinkedSourcesFromCloud(
      bridge,
      { appId },
      { trigger: "manual", assumeRemoteChanged: true, preferRemote: true },
    );
    markAppCodeBaselineSynced(appId, code);
    return { appId, code, tursoScheduled: false, turso, registryMigrationsApplied };
  }

  const { scheduleTursoPullForAppOpen } = await import("../tursoPullScheduler.js");
  scheduleTursoPullForAppOpen(appId);
  return { appId, code, tursoScheduled: true, registryMigrationsApplied };
}

/** Get updates. Queued behind any publish of the same app (see appSyncLock). */
export async function pullAppFromCloud(
  appId: string,
  options: Parameters<typeof pullAppFromCloudLocked>[1],
): Promise<PullAppFromCloudResult> {
  if (options.dryRun) {
    return pullAppFromCloudLocked(appId, options);
  }
  const { withAppSyncLock } = await import("./appSyncLock.js");
  return withAppSyncLock(appId, "get-updates", () => pullAppFromCloudLocked(appId, options));
}
