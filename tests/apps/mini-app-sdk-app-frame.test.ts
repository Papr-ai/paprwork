/** papr-app-frame: the full app inside Claude/ChatGPT survives opaque-origin storage errors. */
import { describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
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

describe("papr-app-frame refresh", () => {
  it("leaves Refresh to the Papr card when nested inside it", async () => {
    const src = await import("node:fs").then((fs) => fs.readFileSync("src/resources/mini-app-sdk/papr-app-frame.ts", "utf8"));
    expect(src).toMatch(/hostInfo\?\.name !== "papr"\) addRefreshButton/);
    const card = await import("node:fs").then((fs) => fs.readFileSync("src/gateway/services/mcp/spikeCard.ts", "utf8"));
    expect(card).toContain("pc-refresh");
    expect(card).toContain("nest?.reload()");
  });

  it("adds one Refresh button that reloads the frame", async () => {
    const { addRefreshButton } = await import("../../src/resources/mini-app-sdk/papr-app-frame.ts");
    const reload = vi.fn();
    const doc = new Window().document;
    const win = { document: doc, location: { reload } } as unknown as typeof globalThis;
    const b = addRefreshButton(win)!;
    expect(b.getAttribute("aria-label")).toBe("Refresh");
    expect(addRefreshButton(win)).toBeNull();
    b.click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("reuses the app ref saved in window.name after a reload", async () => {
    const { savedRef } = await import("../../src/resources/mini-app-sdk/papr-app-frame.ts");
    const ok = { name: 'papr-app-ref:{"namespaceId":"n1","slug":"s1"}' } as unknown as typeof globalThis;
    expect(savedRef(ok)).toEqual({ namespaceId: "n1", slug: "s1" });
    expect(savedRef({ name: "something-else" } as unknown as typeof globalThis)).toBeNull();
    expect(savedRef({ name: "papr-app-ref:{bad" } as unknown as typeof globalThis)).toBeNull();
  });
});

describe("Papr card auto-refresh", () => {
  it("polls papr_app_version while the app is open and reloads when it moves or the card comes back into view", async () => {
    const card = await import("node:fs").then((fs) => fs.readFileSync("src/gateway/services/mcp/spikeCard.ts", "utf8"));
    expect(card).toContain('name: "papr_app_version"');
    expect(card).toMatch(/v !== w\.v\) nest\?\.reload\(\)/);
    expect(card).toContain("visibilitychange");
    expect(card).toContain("watchApp(sc)");
  });
});
