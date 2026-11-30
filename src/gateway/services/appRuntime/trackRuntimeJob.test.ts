import { describe, expect, it, vi } from "vitest";
import { isRuntimeWaitTimeout, trackRuntimeJobUntilDone } from "./trackRuntimeJob.js";

const noSleep = async () => {};
const t0 = "2026-11-30T05:52:55.000Z";

describe("isRuntimeWaitTimeout", () => {
  it("matches only the memory wait timeout", () => {
    expect(isRuntimeWaitTimeout(new Error("Memory server request timed out after 90000ms"))).toBe(true);
    expect(isRuntimeWaitTimeout(new Error("Runtime job-run failed (500): boom"))).toBe(false);
  });
});

describe("trackRuntimeJobUntilDone", () => {
  it("keeps following while running, then reports the real result", async () => {
    const seq = [
      { status: "running" },
      { status: "running" },
      { status: "failed", completedAt: "2026-11-30T05:54:35.000Z", error: "Exit code 1" },
    ];
    const onDone = vi.fn();
    await trackRuntimeJobUntilDone({ jobId: "j", startedAt: t0, getStatus: async () => seq.shift()!, onDone, onGiveUp: vi.fn(), sleep: noSleep });
    expect(onDone).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", error: "Exit code 1" }));
  });

  it("ignores the previous run's completed status", async () => {
    const seq = [
      { status: "completed", completedAt: "2026-11-30T00:38:49.000Z" },
      { status: "completed", completedAt: "2026-11-30T05:54:35.000Z" },
    ];
    const onDone = vi.fn();
    await trackRuntimeJobUntilDone({ jobId: "j", startedAt: t0, getStatus: async () => seq.shift()!, onDone, onGiveUp: vi.fn(), sleep: noSleep });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone.mock.calls[0][0].completedAt).toBe("2026-11-30T05:54:35.000Z");
  });

  it("survives transient status errors and gives up on 404 or deadline", async () => {
    let n = 0;
    const onDone = vi.fn();
    await trackRuntimeJobUntilDone({
      jobId: "j", startedAt: t0, sleep: noSleep, onDone, onGiveUp: vi.fn(),
      getStatus: async () => { if (n++ === 0) throw new Error("503"); return { status: "completed", completedAt: "2026-11-30T05:55:00.000Z" }; },
    });
    expect(onDone).toHaveBeenCalled();
    const gone = vi.fn();
    await trackRuntimeJobUntilDone({ jobId: "j", startedAt: t0, sleep: noSleep, onDone: vi.fn(), onGiveUp: gone, getStatus: async () => null });
    expect(gone).toHaveBeenCalled();
    const late = vi.fn();
    await trackRuntimeJobUntilDone({ jobId: "j", startedAt: t0, sleep: noSleep, maxWaitMs: 0, onDone: vi.fn(), onGiveUp: late, getStatus: async () => ({ status: "running" }) });
    expect(late).toHaveBeenCalled();
  });
});
