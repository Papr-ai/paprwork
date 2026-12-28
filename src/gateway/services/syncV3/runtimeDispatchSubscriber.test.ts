import { describe, expect, it, vi } from "vitest";
import { parseSseDataBlock } from "./runtimeDispatchSubscriber.js";
import { pullDbChangesWithRetry, runRequestedJob } from "../cloudSync/cloudSyncHeartbeat.js";

describe("parseSseDataBlock", () => {
  it("reads a db_changed event from memory", () => {
    const m = parseSseDataBlock('data: {"type":"db_changed","shortName":"release","dbId":"db-7d873f7a","tables":["prs"]}');
    expect(m).toEqual({ kind: "db_changed", event: { shortName: "release", dbId: "db-7d873f7a", jobId: undefined, tables: ["prs"] } });
  });
  it("still reads job runtime patches", () => {
    const m = parseSseDataBlock('data: {"type":"job_runtime_patch","patch":{"jobId":"j1"}}');
    expect(m).toEqual({ kind: "patch", patch: { jobId: "j1" } });
  });
  it("ignores keepalives, unknown types and db_changed without a name", () => {
    expect(parseSseDataBlock(": keepalive")).toBeNull();
    expect(parseSseDataBlock('data: {"type":"other"}')).toBeNull();
    expect(parseSseDataBlock('data: {"type":"db_changed"}')).toBeNull();
  });
});

describe("pullDbChangesWithRetry", () => {
  const noSleep = async () => undefined;
  const result = (pulled: number, failed = 0) => ({ pulled, pushed: 0, failed });

  it("pulls once when the change is already there", async () => {
    let calls = 0;
    const r = await pullDbChangesWithRetry([{ dbId: "d" }], async () => (calls++, result(1)), [250, 1000], noSleep);
    expect(r).toEqual({ pulled: 1, pushed: 0, attempts: 1 });
  });

  it("retries an empty pull until the replica catches up", async () => {
    const seq = [result(0), result(0), result(1)];
    const waited: number[] = [];
    const r = await pullDbChangesWithRetry([{ dbId: "d" }], async () => seq.shift()!, [250, 1000, 3000], async (ms) => { waited.push(ms); });
    expect(r.attempts).toBe(3);
    expect(r.pulled).toBe(1);
    expect(waited).toEqual([250, 1000]);
  });

  it("gives up after the last wait and leaves it to the heartbeat", async () => {
    let calls = 0;
    const r = await pullDbChangesWithRetry([{ dbId: "d" }], async () => (calls++, result(0)), [250, 1000, 3000], noSleep);
    expect(calls).toBe(4);
    expect(r.pulled).toBe(0);
  });

  it("does not retry a real failure", async () => {
    let calls = 0;
    await pullDbChangesWithRetry([{ dbId: "d" }], async () => (calls++, result(0, 1)), [250], noSleep);
    expect(calls).toBe(1);
  });
});

describe("run_job requests from the cloud", () => {
  it("reads a run_job event", () => {
    const m = parseSseDataBlock('data: {"type":"run_job","requestId":"r1","jobId":"sync","params":{"A":"1"},"source":"app"}');
    expect(m).toEqual({ kind: "run_job", request: { requestId: "r1", jobId: "sync", params: { A: "1" }, source: "app" } });
  });
  it("ignores run_job without a job or request id", () => {
    expect(parseSseDataBlock('data: {"type":"run_job","jobId":"sync"}')).toBeNull();
    expect(parseSseDataBlock('data: {"type":"run_job","requestId":"r1"}')).toBeNull();
  });
  it("runs the job locally with its params, and survives a failure", async () => {
    const calls: unknown[] = [];
    const ok = await runRequestedJob({ requestId: "r1", jobId: "sync", params: { A: "1" } }, { runJob: async (...a) => void calls.push(a) });
    expect(ok).toBe(true);
    expect(calls).toEqual([["sync", { A: "1" }]]);
    const bad = await runRequestedJob({ requestId: "r2", jobId: "x" }, { runJob: async () => { throw new Error("Job is already running"); } });
    expect(bad).toBe(false);
  });

  it("won't run a job installed from the cloud that isn't turned on here", async () => {
    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const root = await fsp.mkdtemp(`${os.tmpdir()}/held-run-`);
    const paprRoot = await import("../../../core/utils/paprRoot.js");
    const spy = vi.spyOn(paprRoot, "getPaprRoot").mockReturnValue(root);
    const { holdJobs, resetHeldJobsCacheForTests } = await import("../jobs/heldJobs.js");
    resetHeldJobsCacheForTests();
    await holdJobs(root, ["held-job"]);
    try {
      const calls: unknown[] = [];
      const ok = await runRequestedJob({ requestId: "r3", jobId: "held-job" }, { runJob: async (...a) => void calls.push(a) });
      expect(ok).toBe(false);
      expect(calls).toEqual([]);
    } finally {
      spy.mockRestore();
      resetHeldJobsCacheForTests();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
