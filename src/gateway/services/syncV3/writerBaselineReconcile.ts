/**
 * Align local writer OID cache with remote repo HEAD before push.
 *
 * Without this, the first push for a new app id (e.g. after namespace copy) sends
 * parentHash "" for paths that already exist on cloud main → 409 on README.md.
 */

import { fetchAppRepoHead } from "./AppOpsClient.js";
import { removeAppRepoCommitCursor } from "./appRepoCommittedFanout.js";
import {
  overwriteOidCacheFromHead,
  readOidCache,
  removeAppFromOidCache,
} from "./OidCache.js";
import { removeOutboxEntriesForApp } from "./SyncOutbox.js";
import { clearWriterConflictsForApp } from "./writerConflict.js";

export interface WriterBaselineReconcileResult {
  realigned: boolean;
  pathsUpdated: number;
  remoteCommitSha?: string;
}

async function localFileExists(appId: string, repoPath: string): Promise<boolean> {
  const { promises: fs } = await import("node:fs");
  const { getPaprRoot } = await import("../../../core/utils/paprRoot.js");
  const { localPathForRepoPath } = await import("./syncDeletes.js");
  return fs.access(localPathForRepoPath(getPaprRoot(), appId, repoPath)).then(() => true, () => false);
}

export function oidCacheNeedsRealignWithHead(
  appCache: Record<string, string> | undefined,
  headFiles: ReadonlyArray<{ path: string; blobOid: string }>,
): boolean {
  if (headFiles.length === 0) {
    return false;
  }
  if (!appCache || Object.keys(appCache).length === 0) {
    return true;
  }
  for (const file of headFiles) {
    if (appCache[file.path] !== file.blobOid) {
      return true;
    }
  }
  return false;
}

export async function reconcileOidCacheWithRemoteHead(
  appId: string,
  headFiles: ReadonlyArray<{ path: string; blobOid: string }>,
  existsHere: (appId: string, repoPath: string) => Promise<boolean> = localFileExists,
): Promise<WriterBaselineReconcileResult> {
  const trimmed = appId.trim();
  if (!trimmed || headFiles.length === 0) {
    return { realigned: false, pathsUpdated: 0 };
  }

  const cache = await readOidCache();
  const appCache = cache.apps[trimmed] ?? {};
  // Only fill paths we have NO baseline for (fresh app id, namespace copy).
  // Never replace a known OID with HEAD's: that OID is what this copy last
  // synced, and the writer's parentHash check is what stops a stale copy from
  // overwriting newer cloud commits (merged proposals, other devices). A
  // stale baseline must 409 into the conflict flow, not be papered over.
  //
  // Only for files this computer has. A path on HEAD that is absent here is an
  // update still to pull (a teammate's direct publish, an accepted proposal):
  // stamping HEAD's OID on it told Get updates "already have it", so the owner
  // never received a Maintainer's migration (dev, Dec 9: B's 0040 on A).
  // Pushes only send files that exist here, so absent ones need no baseline.
  const unknown = headFiles.filter((file) => appCache[file.path] === undefined);
  const missing: typeof unknown = [];
  for (const file of unknown) if (await existsHere(trimmed, file.path)) missing.push(file);
  if (missing.length === 0) {
    return { realigned: false, pathsUpdated: 0 };
  }

  await overwriteOidCacheFromHead(trimmed, [
    ...Object.entries(appCache).map(([p, blobOid]) => ({ path: p, blobOid })),
    ...missing,
  ]);
  return { realigned: true, pathsUpdated: missing.length };
}

/**
 * Fetch writer HEAD and realign OID cache when local baseline is missing or stale.
 * Safe to call before every push — no-op when cache already matches HEAD.
 */
export async function ensureWriterBaselineBeforePush(
  appId: string,
): Promise<WriterBaselineReconcileResult> {
  const trimmed = appId.trim();
  if (!trimmed) {
    return { realigned: false, pathsUpdated: 0 };
  }

  let head;
  try {
    head = await fetchAppRepoHead(trimmed, { seedOidCache: false });
  } catch {
    return { realigned: false, pathsUpdated: 0 };
  }

  const result = await reconcileOidCacheWithRemoteHead(trimmed, head.files);
  if (result.realigned) {
    console.log(
      `[SyncV3] Realigned writer OID baseline for ${trimmed} from remote HEAD ` +
        `(${result.pathsUpdated} path(s), commit ${head.commitSha.slice(0, 7)})`,
    );
  }

  return { ...result, remoteCommitSha: head.commitSha };
}

/**
 * Drop local writer bookkeeping for an app (OID cache, cursors, outbox, conflicts).
 * Used after namespace copy so the fork does not inherit stale publish baselines.
 */
export async function clearWriterLocalStateForApp(
  appId: string,
  paprHome?: string,
): Promise<void> {
  const trimmed = appId.trim();
  if (!trimmed) {
    return;
  }
  clearWriterConflictsForApp(trimmed);
  await removeAppFromOidCache(trimmed, paprHome);
  const { removeAppFromSyncManifest } = await import("./SyncManifest.js");
  await removeAppFromSyncManifest(trimmed, paprHome);
  await removeAppRepoCommitCursor(trimmed, paprHome);
  await removeOutboxEntriesForApp(trimmed);
}
