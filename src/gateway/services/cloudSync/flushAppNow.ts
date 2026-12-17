/**
 * Ordered cross-layer flush for Upload now (SYNC_CONTRACT §12.1).
 *
 * Plan A (replica rollout): local migrations → cutover (legacy → replica) → git → publish.
 * Legacy-only: log catch-up → schema/row push → log catch-up → writer ops → publish.
 */

import { isParkedReplicaError as isParkedReplicaErrorShared } from "../tursoReplica/tursoReplicaErrors.js";
import { isBacklogHoldError } from "../tursoReplica/replicaBacklogGuard.js";
import * as path from "path";
import type { CloudSyncService } from "../CloudSyncService.js";
import {
  dedupeLinkedSourcesBySyncKey,
  discoverTursoLinkedSources,
  linkedSourceAsAppDataSource,
  linkedSourceSyncKey,
  type TursoLinkedSource,
} from "../tursoLinkedSources.js";
import {
  pushLinkedSourceWithReplicaRouting,
  shouldSkipTursoPushInFlushForReplicaSource,
  shouldUseTursoReplicaForSource,
} from "../tursoReplica/tursoReplicaRouting.js";
import {
  awaitTursoPushInFlightForSyncKeys,
  cancelScheduledTursoPushForSyncKeys,
  withTursoPushInFlight,
} from "../tursoPushScheduler.js";
import { applyLocalMigrationsForApp } from "./applyLocalMigrationsForApp.js";
import { webReady } from "./webReady.js";
import { yieldEventLoop } from "./yieldEventLoop.js";
import {
  isLegacyWorkspaceRowSyncEnabled,
  shouldRunReplicaCutover,
} from "../../utils/tursoReplicaEnabled.js";

async function runPlanACutoverForUpload(appId: string): Promise<void> {
  const {
    runReplicaCutoverForAppUpload,
    formatReplicaCutoverUploadFailure,
  } = await import(
    "../tursoReplica/cutover/tursoReplicaCutoverOrchestrator.js"
  );

  const { reportFlushProgress } = await import("./flushProgress.js");
  await reportFlushProgress(appId, {
    layer: "turso",
    label: "Migrating database to cloud sync…",
    detail: "One-time upgrade from legacy sync to Plan A replica (same Turso database).",
  });

  const batch = await runReplicaCutoverForAppUpload(appId);
  const failure = formatReplicaCutoverUploadFailure(batch);
  if (failure) {
    throw new Error(failure);
  }

  if (batch.succeeded > 0) {
    console.log(
      `[CloudSync] flushAppNow cutover succeeded for ${appId}: ` +
        `${batch.succeeded} database(s) now syncMode=replica`,
    );
  }
}

export interface FlushAppNowResult {
  appId: string;
  localMigrationsApplied: string[];
  tursoPushed: boolean;
  webReady: boolean;
  webReadyReason?: string;
  published: boolean;
  catalogError?: string;
}

export interface FlushAppNowOptions {
  skipTursoReschedule?: boolean;
}

async function catchUpAppLinkedSources(
  appSources: Awaited<ReturnType<typeof discoverTursoLinkedSources>>,
): Promise<void> {
  const { catchUpLinkedSourceFromWorkspaceLog } =
    await import("../syncV3/workspaceLogSync.js");
  for (const source of appSources) {
    await catchUpLinkedSourceFromWorkspaceLog(source);
  }
}

export function isParkedReplicaError(error: string | undefined | null): boolean {
  return isParkedReplicaErrorShared(error);
}

async function pushLinkedSourcesForFlush(
  pushSources: TursoLinkedSource[],
  syncKeys: string[],
  options?: { replicaOnly?: boolean; legacyOnly?: boolean },
): Promise<boolean> {
  cancelScheduledTursoPushForSyncKeys(syncKeys);
  await awaitTursoPushInFlightForSyncKeys(syncKeys);

  const sourcesNeedingTursoPush: TursoLinkedSource[] = [];
  const { isReplicaHeld } = await import("../tursoReplica/replicaPublishHold.js");
  for (const source of pushSources) {
    if (isReplicaHeld(source.dbPath)) {
      // Breaking migration waiting: finalizeAppRepoMutation publishes it before the code (option A).
      console.log(`[CloudSync] flushAppNow: ${source.alias} held for publish — skipping row push`);
      continue;
    }
    const appSource = linkedSourceAsAppDataSource(source);
    if (options?.replicaOnly && !shouldUseTursoReplicaForSource(appSource)) {
      continue;
    }
    if (options?.legacyOnly && shouldUseTursoReplicaForSource(appSource)) {
      continue;
    }
    const skip = await shouldSkipTursoPushInFlushForReplicaSource(source);
    if (skip) {
      console.log(
        `[CloudSync] flushAppNow skipping Turso push for ${source.alias} — replica auto-synced`,
      );
    } else {
      sourcesNeedingTursoPush.push(source);
    }
  }

  if (sourcesNeedingTursoPush.length === 0) {
    return false;
  }

  const { reportFlushProgress } = await import("./flushProgress.js");
  await reportFlushProgress(sourcesNeedingTursoPush[0]!.appId, {
    layer: "turso",
    label: "Syncing database to Turso…",
    detail: `Pushing ${sourcesNeedingTursoPush.length} linked database(s) via replica.`,
  });

  const { quiesceReplicaPathForPublish, releaseReplicaPublishQuiesce } =
    await import("../tursoReplica/tursoReplicaPublishQuiesce.js");
  for (const source of sourcesNeedingTursoPush) {
    if (shouldUseTursoReplicaForSource(linkedSourceAsAppDataSource(source))) {
      quiesceReplicaPathForPublish(source.dbPath);
    }
  }

  let tursoPushed = false;
  try {
    await withTursoPushInFlight(syncKeys, async () => {
      for (const source of sourcesNeedingTursoPush) {
        let pushResult: Awaited<ReturnType<typeof pushLinkedSourceWithReplicaRouting>>;
        try {
          pushResult = await pushLinkedSourceWithReplicaRouting(source);
        } catch (err) {
          // replica.pull() throws (rather than returns) the parked error.
          const message = err instanceof Error ? err.message : String(err);
          if (!isParkedReplicaError(message)) {
            throw err;
          }
          pushResult = { ok: false, error: message } as typeof pushResult;
        }
        if (pushResult.ok) {
          tursoPushed = true;
        } else if (isBacklogHoldError(pushResult.error)) {
          // Held on purpose (churn backlog): the user decides via repair_cloud_sync.
          // Don't fail publish / cloud-run flushes of every app that links the DB.
          console.warn(
            `[CloudSync] flushAppNow skipping Turso push for ${source.alias} — backlog held: ` +
              `${(pushResult.error ?? "").slice(0, 160)}`,
          );
        } else if (isParkedReplicaError(pushResult.error)) {
          // A parked replica has sync paused *by design* for this session (local
          // reads/writes still work). Aborting here blocked publishing every app
          // that merely links the DB — e.g. a read-only shared "dataroom" — and
          // the code upload never ran. Skip it; it catches up after a restart.
          console.warn(
            `[CloudSync] flushAppNow skipping Turso push for ${source.alias} — replica parked: ` +
              `${(pushResult.error ?? "").slice(0, 160)}`,
          );
        } else {
          throw new Error(
            `Turso push failed for ${source.alias}: ${pushResult.error ?? "unknown"}`,
          );
        }
      }
    });
  } finally {
    for (const source of sourcesNeedingTursoPush) {
      if (shouldUseTursoReplicaForSource(linkedSourceAsAppDataSource(source))) {
        releaseReplicaPublishQuiesce(source.dbPath);
      }
    }
  }
  return tursoPushed;
}

export async function flushAppNow(
  sync: CloudSyncService,
  appId: string,
  options?: FlushAppNowOptions,
): Promise<FlushAppNowResult> {
  const { withAppSyncLock } = await import("../syncV3/appSyncLock.js");
  return withAppSyncLock(appId, "publish", () => flushAppNowLocked(sync, appId, options));
}

async function flushAppNowLocked(
  sync: CloudSyncService,
  appId: string,
  options?: FlushAppNowOptions,
): Promise<FlushAppNowResult> {
  const paprDir = sync.getPaprDir();
  const appsRoot = path.join(paprDir, "apps");
  const planACutover = shouldRunReplicaCutover();
  const legacyRowSync = isLegacyWorkspaceRowSyncEnabled();

  console.log(
    `[CloudSync] flushAppNow appId=${appId} planACutover=${planACutover} legacyRowSync=${legacyRowSync}`,
  );

  const linkedSources = await discoverTursoLinkedSources(appsRoot);
  const appSources = linkedSources.filter((source) => source.appId === appId);
  const pushSources = dedupeLinkedSourcesBySyncKey(appSources);
  const syncKeys = pushSources.map((source) => linkedSourceSyncKey(source));

  // Private tables: refuse before anything leaves this machine, so a broken
  // frontend never goes live against a table the host would refuse.
  const { assertPrivateTablesPublishable } = await import("../privateTablePublishGate.js");
  await assertPrivateTablesPublishable(path.join(appsRoot, appId));
  // Someone else's publish is on the web and not here yet: pull first.
  const { assertWebNotAheadOfLocal } = await import("./publishWebAheadGuard.js");
  await assertWebNotAheadOfLocal(appId);

  let localMigrationsApplied: string[] = [];
  let tursoPushed = false;

  localMigrationsApplied = await applyLocalMigrationsForApp(appId, appsRoot);
  if (localMigrationsApplied.length > 0) {
    console.log(
      `[CloudSync] Applied local migrations for ${appId}: ${localMigrationsApplied.join(", ")}`,
    );
    const { reportFlushProgress } = await import("./flushProgress.js");
    await reportFlushProgress(appId, {
      layer: "turso",
      label: "Preparing local database…",
      detail: `Applied ${localMigrationsApplied.length} migration(s) locally before cloud sync.`,
    });
  }
  await yieldEventLoop();

  if (planACutover) {
    await runPlanACutoverForUpload(appId);
    await yieldEventLoop();

    // Uncutover DBs may still use legacy workspace log; replica DBs need an
    // explicit push on manual Publish (auto-sync is off in manual upload mode).
    const legacyPushed = await pushLinkedSourcesForFlush(pushSources, syncKeys, {
      legacyOnly: true,
    });
    const replicaPushed = await pushLinkedSourcesForFlush(pushSources, syncKeys, {
      replicaOnly: true,
    });
    tursoPushed = legacyPushed || replicaPushed;
    await yieldEventLoop();
  } else if (legacyRowSync) {
    await catchUpAppLinkedSources(appSources);
    await yieldEventLoop();

    tursoPushed = await pushLinkedSourcesForFlush(pushSources, syncKeys);
    await yieldEventLoop();

    await catchUpAppLinkedSources(appSources);
    await yieldEventLoop();
  }

  const { reportFlushProgress } = await import("./flushProgress.js");
  await reportFlushProgress(appId, {
    layer: "git",
    label: "Uploading app files…",
    detail: "Syncing code and migration files to the cloud repository.",
  });

  let writerPushed = false;
  try {
    const { finalizeAppRepoMutation } = await import(
      "../syncV3/finalizeAppRepoMutation.js"
    );
    const finalizeResult = await finalizeAppRepoMutation(paprDir, appId, {
      source: "desktop-flush",
      sync,
      skipCatalog: true,
      onProgress: (label, detail) => {
        void reportFlushProgress(appId, { layer: "git", label, detail });
      },
    });
    writerPushed = finalizeResult.writerPushed;
  } catch (err) {
    const { AppOpsConflictError } = await import("../syncV3/AppOpsClient.js");
    if (err instanceof AppOpsConflictError) {
      throw err;
    }
    throw new Error(`App sync failed: ${(err as Error).message}`);
  }
  await yieldEventLoop();

  await reportFlushProgress(appId, {
    layer: "git",
    label: "Checking web readiness…",
    detail: "Confirming code and database are both live in the cloud.",
  });
  const ready = await webReady(appId, paprDir);
  let published = false;
  let catalogError: string | undefined;

  if (ready.ready) {
    await reportFlushProgress(appId, {
      layer: "git",
      label: "Updating app catalog…",
      detail: "Refreshing the shared app listing.",
    });
    const { syncPublishedAppCatalogLayer } = await import(
      "../syncV3/syncPublishedAppCatalogLayer.js"
    );
    const catalogResult = await syncPublishedAppCatalogLayer(appId, {
      afterWriterChange: writerPushed,
    });
    catalogError = catalogResult.catalogError;

    if (catalogError) {
      console.warn(
        `[CloudSync] flushAppNow web-ready but catalog sync failed for ${appId}: ${catalogError}`,
      );
    } else {
      await reportFlushProgress(appId, {
        layer: "git",
        label: "Refreshing share links…",
        detail: "Updating links for apps that are shared.",
      });
      await sync.runPostFlushHooks({
        skipTursoReschedule: options?.skipTursoReschedule ?? true,
        appIds: [appId],
      });
      published = true;
      console.log(`[CloudSync] flushAppNow verified + web-ready for ${appId}`);
      if (catalogResult.published) {
        const { markPublishComplete } = await import("./publishCompletion.js");
        await markPublishComplete(appId, paprDir);
      }
    }
  } else {
    console.warn(
      `[CloudSync] flushAppNow complete but not web-ready for ${appId}: ${ready.reason ?? "unknown"}${ready.detail ? ` (${ready.detail})` : ""}`,
    );
  }

  return {
    appId,
    localMigrationsApplied,
    tursoPushed,
    webReady: ready.ready,
    webReadyReason: ready.reason,
    published,
    catalogError,
  };
}
