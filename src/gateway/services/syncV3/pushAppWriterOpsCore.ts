/**
 * Writer ops push for a paprDir — usable from desktop CloudSync and cloud sandbox.
 */

import type { CloudSyncService } from "../CloudSyncService.js";
import {
  collectAppOpFiles,
  MAX_OP_BATCH_CONTENT_BYTES,
  refreshOpParentHashes,
  resolveWriterSyncedLocalPaths,
} from "./collectAppOpFiles.js";
import { postAppOps } from "./AppOpsClient.js";
import {
  appendOutboxEntry,
  listPendingOutboxEntries,
  markOutboxAcked,
  markOutboxDeadLetter,
  markOutboxFailed,
  markOutboxInflight,
} from "./SyncOutbox.js";
import {
  isPermanentWriterClientError,
  writerErrorMessage,
} from "./writerOutboxErrors.js";
import { ensureAppRepoRecord, getAppRepoRecord } from "./AppRepoClient.js";
import { ensureWriterBaselineBeforePush } from "./writerBaselineReconcile.js";
import type { PushAppViaWriterResult } from "./pushAppViaWriterOps.js";
import type { AppRepoCommittedEvent } from "./appRepoCommittedFanout.js";

const MAX_OUTBOX_ATTEMPTS = 5;

export interface PushAppWriterOpsForPaprDirOptions {
  paprDir: string;
  appId: string;
  message?: string;
  author?: string;
  /** Called with workspace-relative paths after a successful push. */
  onSynced?: (relativePaths: readonly string[]) => void | Promise<void>;
  /** When true, skip prepareAppForCloudGitSync (caller already prepared). */
  skipPrepare?: boolean;
  /** Step labels for the share chip / flush timings ("Uploading 3 files…"). */
  onProgress?: (label: string, detail?: string) => void;
  /**
   * Deliver the commit event. Default: in-process fanout. The publish worker
   * passes a collector so the gateway (which owns the subscribers) fans out.
   */
  fanout?: (event: AppRepoCommittedEvent) => Promise<void>;
}

async function handleOutboxPushFailure(
  entryId: string,
  err: unknown,
  attempts: number,
): Promise<never> {
  const message = writerErrorMessage(err);
  if (isPermanentWriterClientError(err) || attempts >= MAX_OUTBOX_ATTEMPTS) {
    await markOutboxDeadLetter(entryId, message);
  } else {
    await markOutboxFailed(entryId, message);
  }
  throw err;
}

async function markSyncedPaths(
  paprDir: string,
  appId: string,
  onSynced?: PushAppWriterOpsForPaprDirOptions["onSynced"],
): Promise<void> {
  const relativePaths = await resolveWriterSyncedLocalPaths(paprDir, appId);
  if (onSynced) {
    await onSynced(relativePaths);
  }
}

/** Upper bound on follow-up flushes for one publish (6MB each). */
const MAX_PUBLISH_ROUNDS = 12;

/**
 * "Part N of X" for a publish that needs several 6MB flushes. `deferred`
 * counts every file not yet looked at (some turn out unchanged), so this is
 * an upper estimate that shrinks as parts go out; never below the next part,
 * never above the round cap.
 */
export function estimatePublishParts(
  partsDone: number,
  deferred: number,
  filesPerPart: number,
): number {
  const more = Math.max(1, Math.ceil(deferred / Math.max(1, filesPerPart)));
  return Math.min(MAX_PUBLISH_ROUNDS, partsDone + more);
}

function formatBatchMb(): string {
  return `${Math.round(MAX_OP_BATCH_CONTENT_BYTES / (1024 * 1024))} MB`;
}

/**
 * Publish an app, sending every changed file. One flush carries at most
 * MAX_OP_BATCH_CONTENT_BYTES; the rest used to wait for the next publish, and
 * an app whose backend rebuilds every handler on each publish (TruPointe)
 * never got the alphabetically-late handlers up at all. Keep flushing until
 * nothing is held back, so one publish ships the whole app.
 */
export async function pushAppWriterOpsForPaprDir(
  options: PushAppWriterOpsForPaprDirOptions,
): Promise<PushAppViaWriterResult> {
  let result = await pushAppWriterOpsOnce(options);
  let rounds = 1;
  let lastBatchFiles = result.filesSent;
  while (result.deferred > 0 && rounds < MAX_PUBLISH_ROUNDS) {
    const total = estimatePublishParts(rounds, result.deferred, lastBatchFiles);
    options.onProgress?.(
      `Uploading part ${rounds + 1} of ${total}…`,
      `Large app: sent in ${formatBatchMb()} parts. ${result.deferred} more file(s) to check.`,
    );
    const next = await pushAppWriterOpsOnce({ ...options, skipPrepare: true });
    lastBatchFiles = next.filesSent;
    rounds += 1;
    result = {
      ...next,
      commitSha: next.commitSha ?? result.commitSha,
      filesSent: result.filesSent + next.filesSent,
      outboxReplayed: result.outboxReplayed + next.outboxReplayed,
    };
    if (next.filesSent === 0) break;
  }
  if (result.deferred > 0) {
    console.warn(
      `[pushAppWriterOps] ${options.appId}: ${result.deferred} file(s) still waiting after ${rounds} rounds`,
    );
  }
  return result;
}

async function pushAppWriterOpsOnce(
  options: PushAppWriterOpsForPaprDirOptions,
): Promise<PushAppViaWriterResult> {
  const {
    paprDir,
    appId,
    message,
    author = "paprwork-desktop",
    onSynced,
    onProgress,
  } = options;

  onProgress?.("Checking cloud copy…", "Confirming the app repo and its last upload.");
  await ensureAppRepoRecord(appId);
  await ensureWriterBaselineBeforePush(appId);

  let outboxReplayed = 0;
  const pending = await listPendingOutboxEntries(appId);
  for (const entry of pending) {
    if (entry.attempts >= MAX_OUTBOX_ATTEMPTS) {
      await markOutboxDeadLetter(
        entry.id,
        entry.lastError ?? "Exceeded max outbox retry attempts",
      );
      continue;
    }
    onProgress?.("Retrying a queued upload…", `${entry.files.length} file(s) from an earlier attempt.`);
    await markOutboxInflight(entry.id);
    const files = await refreshOpParentHashes(appId, entry.files);
    if (files.length === 0) {
      await markOutboxAcked(entry.id, entry.commitSha ?? "noop");
      continue;
    }
    try {
      const ack = await postAppOps(appId, {
        files,
        author: entry.author,
        message: entry.message,
        idempotencyKey: entry.idempotencyKey,
      });
      await markOutboxAcked(entry.id, ack.commitSha);
      outboxReplayed += 1;
    } catch (err) {
      return handleOutboxPushFailure(entry.id, err, entry.attempts + 1);
    }
  }

  if (!options.skipPrepare) {
    const { prepareAppForCloudGitSync } =
      await import("../cloudSync/prepareAppsForCloud.js");
    await prepareAppForCloudGitSync(paprDir, appId);
  }

  onProgress?.("Finding changed files…");
  const collected = await collectAppOpFiles(paprDir, appId);
  if (collected.files.length === 0) {
    await markSyncedPaths(paprDir, appId, onSynced);
    try {
      const { realignLocalAppCodeBaseline } = await import("./appRepoHeadSyncCheck.js");
      const realigned = await realignLocalAppCodeBaseline(appId);
      return {
        appId,
        commitSha: realigned?.commitSha,
        filesSent: 0,
        skippedUnchanged: collected.skippedUnchanged,
        outboxReplayed,
        deferred: collected.deferred,
      };
    } catch {
      return {
        appId,
        filesSent: 0,
        skippedUnchanged: collected.skippedUnchanged,
        outboxReplayed,
        deferred: collected.deferred,
      };
    }
  }

  const commitMessage =
    message ?? `app sync: ${appId} (${collected.files.length} files)`;

  const outboxEntry = await appendOutboxEntry({
    appId,
    files: collected.files,
    author,
    message: commitMessage,
  });

  await markOutboxInflight(outboxEntry.id);
  onProgress?.(
    `Uploading ${collected.files.length} file${collected.files.length === 1 ? "" : "s"}…`,
    "Waiting for the cloud writer to commit.",
  );
  try {
    const ack = await postAppOps(appId, {
      files: collected.files,
      author: outboxEntry.author,
      message: outboxEntry.message,
      idempotencyKey: outboxEntry.idempotencyKey,
    });
    await markOutboxAcked(outboxEntry.id, ack.commitSha);
    await markSyncedPaths(paprDir, appId, onSynced);

    const record = await getAppRepoRecord(appId);
    if (record && ack.commitSha) {
      const fanout =
        options.fanout ??
        (await import("./appRepoCommittedFanout.js")).fanoutAppRepoCommitted;
      await fanout({
        appId,
        commitSha: ack.commitSha,
        githubOrg: record.githubOrg,
        repoName: record.repoName,
        namespaceId: record.namespaceId,
        committedAt: new Date().toISOString(),
      });
    }

    return {
      appId,
      commitSha: ack.commitSha,
      filesSent: collected.files.length,
      skippedUnchanged: collected.skippedUnchanged,
      outboxReplayed,
      deferred: collected.deferred,
    };
  } catch (err) {
    return handleOutboxPushFailure(outboxEntry.id, err, 1);
  }
}

/** Desktop CloudSync wrapper — marks synced paths on the sync service. */
export async function pushAppViaWriterOpsFromSync(
  sync: CloudSyncService,
  appId: string,
  message?: string,
): Promise<PushAppViaWriterResult> {
  const paprDir = sync.getPaprDir();
  return pushAppWriterOpsForPaprDir({
    paprDir,
    appId,
    message,
    author: "paprwork-desktop",
    onSynced: (relativePaths) => {
      for (const relativePath of relativePaths) {
        sync.markRelativePathSynced(relativePath);
      }
    },
  });
}
