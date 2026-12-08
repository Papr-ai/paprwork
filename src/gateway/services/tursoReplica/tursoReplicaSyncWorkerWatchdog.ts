/**
 * Out-of-band watchdog for the sync worker process.
 *
 * Seen in the field (v2.7.18): the gateway exited, the worker's stdin closed, `shutdown()`
 * called `core.closeAll()`, and the native `SyncEngine.close` blocked the main thread for
 * good. The worker's own 3 s exit timer never fired (it runs on the blocked event loop),
 * SIGTERM was ignored, and nobody was left to send SIGKILL because the gateway was gone.
 * The orphan (ppid 1) kept its POSIX lock on a replica for 36 hours; every later open of
 * that database failed with "File is locked by another process", and Publish failed with
 * "couldn't read this copy's migration ledger" until the process was killed by hand.
 *
 * Anything on the main thread can be blocked by native code, so the guard runs on its own
 * thread with its own event loop. It SIGKILLs the worker when
 *   - the parent that spawned it is gone (orphaned), or
 *   - a shutdown was requested and has not finished by its deadline.
 * Committed data is already in the WAL; a kill loses nothing (see SHUTDOWN_DEADLINE_MS).
 */

import { Worker } from "node:worker_threads";

/** How often the watchdog thread checks the parent and the shutdown deadline. */
export const WATCHDOG_POLL_MS = 1_000;

// Plain CommonJS so it runs as an eval worker: no file to resolve inside app.asar.
export const WATCHDOG_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { pid, parentPid, pollMs } = workerData;
let deadline = 0;
function parentGone() {
  if (process.ppid !== parentPid) return true; // POSIX: reparented to init/launchd
  try { process.kill(parentPid, 0); return false; } catch (e) { return e.code === "ESRCH"; } // Windows
}
function die() { try { process.kill(pid, "SIGKILL"); } catch {} }
parentPort.on("message", (m) => { if (m && typeof m.deadlineMs === "number") deadline = Date.now() + m.deadlineMs; });
setInterval(() => { if (parentGone() || (deadline && Date.now() >= deadline)) die(); }, pollMs);
`;

export interface SyncWorkerWatchdog {
  /** Kill the process if it is still alive `ms` from now, even if the main thread is blocked. */
  armShutdownDeadline(ms: number): void;
}

export function startSyncWorkerWatchdog(
  log: (message: string) => void,
  pollMs: number = WATCHDOG_POLL_MS,
): SyncWorkerWatchdog | null {
  try {
    const worker = new Worker(WATCHDOG_SOURCE, {
      eval: true,
      workerData: { pid: process.pid, parentPid: process.ppid, pollMs },
    });
    worker.unref(); // never the reason the process stays alive
    worker.on("error", (error: unknown) =>
      log(`watchdog thread failed: ${error instanceof Error ? error.message : String(error)}`));
    return { armShutdownDeadline: (ms) => worker.postMessage({ deadlineMs: ms }) };
  } catch (error) {
    log(`watchdog thread unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
