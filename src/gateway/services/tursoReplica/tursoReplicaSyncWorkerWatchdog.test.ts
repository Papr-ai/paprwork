import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { WATCHDOG_SOURCE } from "./tursoReplicaSyncWorkerWatchdog.js";

/**
 * A sync worker as seen in the field: the watchdog thread is running, then the main thread
 * blocks forever (stand-in for a native SyncEngine.close that never returns) and ignores
 * SIGTERM. Only the watchdog thread can end it.
 */
const blockedWorker = (armMs: number | null) => `
const { Worker } = require("node:worker_threads");
const w = new Worker(${JSON.stringify(WATCHDOG_SOURCE)}, {
  eval: true, workerData: { pid: process.pid, parentPid: process.ppid, pollMs: 100 },
});
w.unref();
process.on("SIGTERM", () => {});
setTimeout(() => {
  ${armMs === null ? "" : `w.postMessage({ deadlineMs: ${armMs} });`}
  process.stdout.write(String(process.pid) + "\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); // main thread blocked for good
}, 200);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isAlive(pid);
}

function firstLine(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    let buf = "";
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) resolve(Number(buf.slice(0, nl)));
    });
    child.once("error", reject);
  });
}

describe("sync worker watchdog", () => {
  it("kills a worker whose shutdown is stuck in native code", async () => {
    const child = spawn(process.execPath, ["-e", blockedWorker(300)], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = await firstLine(child);
    expect(await waitDead(pid, 5_000)).toBe(true);
  }, 10_000);

  it("kills an orphaned worker after its parent (the gateway) dies", async () => {
    // Middle process plays the gateway: spawns the worker, reports its pid, then exits.
    const gateway = `
const { spawn } = require("node:child_process");
const w = spawn(process.execPath, ["-e", ${JSON.stringify(blockedWorker(null))}], { stdio: ["ignore", "pipe", "inherit"], detached: true });
w.stdout.once("data", (d) => { process.stdout.write(d); process.exit(0); });
`;
    const middle = spawn(process.execPath, ["-e", gateway], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = await firstLine(middle);
    expect(isAlive(pid)).toBe(true);
    expect(await waitDead(pid, 5_000)).toBe(true);
  }, 10_000);

  it("leaves a healthy worker alone while its parent lives", async () => {
    const child = spawn(process.execPath, ["-e", blockedWorker(null)], { stdio: ["ignore", "pipe", "inherit"] });
    const pid = await firstLine(child);
    expect(await waitDead(pid, 1_500)).toBe(false);
    child.kill("SIGKILL");
  }, 10_000);
});
