/** papr-app-frame: the full app inside Claude/ChatGPT survives opaque-origin storage errors. */
import { describe, expect, it } from "vitest";
import { ensureStorage } from "../../src/resources/mini-app-sdk/papr-app-frame.ts";

describe("papr-app-frame", () => {
  it("gives opaque frames working storage", () => {
    const win = {} as typeof globalThis;
    Object.defineProperty(win, "localStorage", { get() { throw new Error("SecurityError"); }, configurable: true });
    ensureStorage(win);
    win.localStorage.setItem("k", "v");
    expect(win.localStorage.getItem("k")).toBe("v");
  });
});
