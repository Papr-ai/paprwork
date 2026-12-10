/**
 * Clear a replica lock held by an orphaned sync worker, at the moment it blocks someone.
 *
 * A sync worker from an earlier gateway session can outlive its gateway (native close
 * wedged, gateway crashed) and keep its POSIX lock on a replica forever. Every open then
 * fails with "Failed locking file '…'. File is locked by another process", which
 * `retryWhileReplicaBusy` treats as contention and waits out — forever, in this case.
 *
 * This runs only after that wait has run out, only for the file named in the error, and
 * only kills a holder that is provably abandoned:
 *   - its command line is a sync worker (`tursoReplicaSyncWorkerEntry`), and
 *   - it is not our own worker, and
 *   - its parent is not a live Papr gateway (it was reparented to init/launchd or a
 *     subreaper). A second Papr instance (dev build, another profile) has a live gateway
 *     parent and is never touched.
 * An abandoned worker serves nobody, so killing it cannot interrupt real work.
 * Zero cost on the happy path: nothing runs unless a lock has already outlasted the retry.
 */

import { execFile } from "node:child_process";

const WORKER_MARK = "tursoReplicaSyncWorkerEntry";
const GATEWAY_MARK = "gateway/index.js";
const LOCKED_FILE = /failed locking file '([^']+)'/i;

export function lockedPathFromError(error: unknown): string | null {
  const msg = error instanceof Error ? error.message : String(error);
  return LOCKED_FILE.exec(msg)?.[1] ?? null;
}

export interface OrphanLockDeps {
  platform: NodeJS.Platform;
  selfPid: number;
  /** stdout of a command, "" on failure or timeout. */
  run(cmd: string, args: string[]): Promise<string>;
  kill(pid: number): void;
  log(message: string): void;
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    // lsof exits 1 when nobody holds the file; stdout is still what we want.
    execFile(cmd, args, { timeout: 3_000 }, (_err, stdout) => resolve(String(stdout ?? "")));
  });
}

const defaultDeps: OrphanLockDeps = {
  platform: process.platform,
  selfPid: process.pid,
  run,
  kill: (pid) => process.kill(pid, "SIGKILL"),
  log: (m) => console.warn(`[ReplicaOrphanLock] ${m}`),
};

async function processInfo(deps: OrphanLockDeps, pid: number): Promise<{ ppid: number; command: string } | null> {
  const m = /^\s*(\d+)\s+(.*)$/s.exec(await deps.run("ps", ["-o", "ppid=,command=", "-p", String(pid)]));
  return m ? { ppid: Number(m[1]), command: m[2]!.trim() } : null;
}

/** Kill orphaned sync workers holding `lockedPath`. Returns the pids killed; never throws. */
export async function clearOrphanLockHolder(
  lockedPath: string,
  deps: OrphanLockDeps = defaultDeps,
): Promise<number[]> {
  if (deps.platform === "win32") return []; // no lsof; Windows releases locks with the handle owner
  const killed: number[] = [];
  try {
    const pids = (await deps.run("lsof", ["-t", "--", lockedPath]))
      .split(/\s+/).filter(Boolean).map(Number).filter((p) => Number.isInteger(p) && p > 0);
    for (const pid of new Set(pids)) {
      if (pid === deps.selfPid) continue;
      const holder = await processInfo(deps, pid);
      if (!holder || !holder.command.includes(WORKER_MARK) || holder.ppid === deps.selfPid) continue;
      if (holder.ppid > 1) {
        const parent = await processInfo(deps, holder.ppid);
        if (parent?.command.includes(GATEWAY_MARK)) continue; // a live gateway still owns it
      }
      deps.kill(pid);
      killed.push(pid);
      deps.log(`killed orphaned sync worker pid=${pid} (parent ${holder.ppid} gone) holding ${lockedPath}`);
    }
  } catch (error) {
    deps.log(`orphan check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return killed;
}
