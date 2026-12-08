import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { autosave } from "./papr-autosave.js";

function mem() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  };
}

describe("papr.autosave", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("typing for 10s at 4 keys/s makes 1 save after idle, not 40", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const s = autosave("k", { save, idleMs: 3000, storage: mem() });
    for (let i = 0; i < 40; i++) {
      s.change({ text: "x".repeat(i + 1) });
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(save).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toEqual({ text: "x".repeat(40) });
  });

  it("maxWaitMs bounds unsaved time during continuous typing", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const s = autosave("k", { save, idleMs: 3000, maxWaitMs: 10_000, storage: mem() });
    for (let i = 0; i < 100; i++) {
      s.change({ i });
      await vi.advanceTimersByTimeAsync(500);
    }
    // 50s of typing, saves forced roughly every 10s
    expect(save.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(save.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("one save in flight; edits during it coalesce into one follow-up with the latest state", async () => {
    let resolve!: () => void;
    const save = vi.fn().mockImplementation(() => new Promise<void>((r) => (resolve = r)));
    const s = autosave("k", { save, idleMs: 2000, storage: mem() });
    s.change({ v: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(1);
    s.change({ v: 2 });
    s.change({ v: 3 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(save).toHaveBeenCalledTimes(1); // still waiting on the first
    resolve();
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toEqual({ v: 3 });
  });

  it("keeps a local copy until saved, then clears it", async () => {
    const storage = mem();
    const save = vi.fn().mockResolvedValue(undefined);
    const s = autosave("plan:1", { save, storage });
    s.change({ t: "hi" });
    expect(autosave("plan:1", { save, storage }).restore()).toEqual({ state: { t: "hi" }, stale: false });
    await s.flush();
    expect(storage.m.size).toBe(0);
  });

  it("retries with backoff after a failure, without losing newer edits", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("500")).mockResolvedValue(undefined);
    const s = autosave("k", { save, idleMs: 2000, storage: mem() });
    s.change({ v: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(s.status()).toBe("error");
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(s.status()).toBe("saved");
  });

  it("clamps idleMs below 2s", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const s = autosave("k", { save, idleMs: 200, storage: mem() });
    s.change({});
    await vi.advanceTimersByTimeAsync(1500);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    expect(save).toHaveBeenCalledTimes(1);
  });
});

describe("papr.autosave version check", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends baseVersion and advances it from the save result", async () => {
    let v = 3;
    const save = vi.fn().mockImplementation(async () => ({ version: ++v }));
    const s = autosave("k", { save, version: 3, storage: mem() });
    s.change({ a: 1 });
    await s.flush();
    s.change({ a: 2 });
    await s.flush();
    expect(save.mock.calls.map((c) => c[1].baseVersion)).toEqual([3, 4]);
    expect(s.version()).toBe(5);
  });

  it("stops on conflict, keeps the local copy, never retries on its own", async () => {
    const storage = mem();
    const onConflict = vi.fn();
    const save = vi.fn().mockResolvedValue({ conflict: true, version: 9 });
    const s = autosave("k", { save, version: 3, onConflict, storage });
    s.change({ mine: true });
    await s.flush();
    expect(s.status()).toBe("conflict");
    expect(onConflict).toHaveBeenCalledWith({ serverVersion: 9, local: { mine: true } });
    s.change({ mine: "more" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(s.restore()?.state).toEqual({ mine: "more" });
  });

  it("a thrown 409 is a conflict too", async () => {
    const save = vi.fn().mockRejectedValue(Object.assign(new Error("409"), { status: 409 }));
    const s = autosave("k", { save, version: 1, storage: mem() });
    s.change({});
    await s.flush();
    expect(s.status()).toBe("conflict");
  });

  it("keepMine re-saves against the server version", async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce({ conflict: true, version: 9 })
      .mockResolvedValueOnce({ version: 10 });
    const s = autosave("k", { save, version: 3, storage: mem() });
    s.change({ x: 1 });
    await s.flush();
    await s.keepMine(9);
    expect(save.mock.calls[1]).toEqual([{ x: 1 }, { baseVersion: 9 }]);
    expect(s.status()).toBe("saved");
    expect(s.version()).toBe(10);
  });

  it("takeTheirs drops the local copy", async () => {
    const storage = mem();
    const save = vi.fn().mockResolvedValue({ conflict: true, version: 9 });
    const s = autosave("k", { save, version: 3, storage });
    s.change({ x: 1 });
    await s.flush();
    s.takeTheirs(9);
    expect(storage.m.size).toBe(0);
    expect(s.status()).toBe("idle");
    expect(s.version()).toBe(9);
  });

  it("restore marks a draft stale when the server moved on", () => {
    const storage = mem();
    autosave("k", { save: vi.fn(), version: 3, storage }).change({ old: true });
    expect(autosave("k", { save: vi.fn(), version: 3, storage }).restore()).toEqual({ state: { old: true }, stale: false });
    expect(autosave("k", { save: vi.fn(), version: 7, storage }).restore()).toEqual({ state: { old: true }, stale: true });
  });

  it("without version, a 409 is retried like any error (no conflict mode)", async () => {
    const save = vi.fn().mockRejectedValueOnce(Object.assign(new Error("409"), { status: 409 })).mockResolvedValue(undefined);
    const s = autosave("k", { save, storage: mem() });
    s.change({});
    await s.flush();
    expect(s.status()).toBe("error");
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.status()).toBe("saved");
  });
});
