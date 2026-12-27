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
  it("checks versions, backs off, suspends out of view and stops after teardown", async () => {
    const { renderSpikeCardHtml } = await import("../../src/gateway/services/mcp/spikeCard.js");
    const { runInNewContext } = await import("node:vm");
    const js = renderSpikeCardHtml().match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
    if (!js) throw new Error("No card module");
    const host = { postMessage: vi.fn() };
    const reload = vi.fn();
    const doc = { hidden: false, addEventListener: vi.fn(), documentElement: {} };
    const win = { parent: host, addEventListener: vi.fn() };
    vi.useFakeTimers();
    try {
      // Exercise the actual rendered module, with an in-memory host and no network.
      const ctx = { window: win, document: doc, Date, setTimeout, clearTimeout, reload,
        ResizeObserver: class { observe() {} } };
      runInNewContext(js + '\nnest = { reload, toNest() {} }; watchApp({ namespaceId: "ns", slug: "demo" });', ctx);
      const visible = doc.addEventListener.mock.calls.find(([name]) => name === "visibilitychange")![1];
      const receive = win.addEventListener.mock.calls.find(([name]) => name === "message")![1];
      const checks = () => host.postMessage.mock.calls.map(([message]) => message)
        .filter((m) => m.params?.name === "papr_app_version");
      const reply = async (version: string) => {
        const { id } = checks().at(-1);
        receive({ source: host, data: { jsonrpc: "2.0", id, result: { structuredContent: { version } } } });
        await vi.advanceTimersByTimeAsync(0);
      };
      expect(checks()).toHaveLength(1);
      expect(checks()[0].params.arguments).toEqual({ namespaceId: "ns", slug: "demo" });
      await reply("v1");
      await vi.advanceTimersByTimeAsync(15000);
      expect(checks()).toHaveLength(2);
      await reply("v1");
      await vi.advanceTimersByTimeAsync(29999);
      expect(checks()).toHaveLength(2);
      expect(reload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(checks()).toHaveLength(3);
      doc.hidden = true;
      visible();
      await reply("v2"); // request started visible, completed hidden
      expect(reload).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      doc.hidden = false;
      visible();
      await reply("v2");
      expect(reload).toHaveBeenCalledOnce();
      doc.hidden = true;
      visible();
      await vi.advanceTimersByTimeAsync(60000);
      expect(checks()).toHaveLength(4);
      doc.hidden = false;
      visible();
      expect(reload).toHaveBeenCalledTimes(2);
      expect(checks()).toHaveLength(5);
      await reply("v3");
      expect(reload).toHaveBeenCalledTimes(2); // no double reload on a long absence
      await vi.advanceTimersByTimeAsync(15000);
      expect(checks()).toHaveLength(6);
      receive({ source: host, data: { jsonrpc: "2.0", method: "ui/resource-teardown" } });
      await reply("v4");
      await vi.advanceTimersByTimeAsync(121000);
      expect(checks()).toHaveLength(6);
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
