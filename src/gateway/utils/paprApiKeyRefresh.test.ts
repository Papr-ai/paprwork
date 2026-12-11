import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearPaprSignInRequired,
  type RefreshIpc,
  refreshPaprApiKeyAfter401,
  resetPaprApiKeyRefreshStateForTests,
} from "./paprApiKeyRefresh.js";

/** Fake Electron main: answers REFRESH_PAPR_API_KEY with the given result. */
function fakeMain(body: { ok: boolean; changed?: boolean; signInRequired?: boolean }) {
  const bus = new EventEmitter();
  const send = vi.fn((msg: Record<string, unknown>) => {
    setImmediate(() =>
      bus.emit("message", { type: "REFRESH_PAPR_API_KEY_RESULT", requestId: msg.requestId, ...body }),
    );
    return true;
  });
  const ipc: RefreshIpc = {
    send,
    connected: true,
    on: (e, fn) => bus.on(e, fn),
    off: (e, fn) => bus.off(e, fn),
  };
  return { ipc, send };
}

describe("refreshPaprApiKeyAfter401", () => {
  beforeEach(() => resetPaprApiKeyRefreshStateForTests());

  it("asks main once for concurrent 401s and reports a new key", async () => {
    const { ipc, send } = fakeMain({ ok: true, changed: true });
    const [a, b] = await Promise.all([
      refreshPaprApiKeyAfter401(ipc, false),
      refreshPaprApiKeyAfter401(ipc, false),
    ]);
    expect([a, b]).toEqual([true, true]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not ask for a retry when the key is unchanged", async () => {
    const { ipc } = fakeMain({ ok: true, changed: false });
    expect(await refreshPaprApiKeyAfter401(ipc, false)).toBe(false);
  });

  it("holds off for the cooldown after an attempt", async () => {
    const { ipc, send } = fakeMain({ ok: true, changed: true });
    await refreshPaprApiKeyAfter401(ipc, false);
    expect(await refreshPaprApiKeyAfter401(ipc, false)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stops asking once main says only a sign-in can fix the key", async () => {
    const { ipc, send } = fakeMain({ ok: false, signInRequired: true });
    expect(await refreshPaprApiKeyAfter401(ipc, false)).toBe(false);
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * 60_000);
    expect(await refreshPaprApiKeyAfter401(ipc, false)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    later.mockRestore();
    // After a fresh sign-in applies a new key, refresh works again.
    clearPaprSignInRequired();
    await refreshPaprApiKeyAfter401(ipc, false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("never touches IPC under test runs", async () => {
    const { ipc, send } = fakeMain({ ok: true, changed: true });
    expect(await refreshPaprApiKeyAfter401(ipc)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});
