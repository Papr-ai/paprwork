/** Expand view: the app's relative files and SVG images load through papr_api. */
import { describe, expect, it, vi } from "vitest";
import { appFilePathOf, createTunnelFetch, swapAppImages } from "./papr-mcp-transport.ts";

const ref = { namespaceId: "ns1", slug: "app" };

describe("appFilePathOf", () => {
  it("maps app-relative URLs", () => {
    expect(appFilePathOf("./content/x.html")).toBe("content/x.html");
    expect(appFilePathOf("content/x.json")).toBe("content/x.json");
  });
  it.each(["/api/db/query", "https://cdn.x/y.js", "data:image/png;base64,AA", "blob:x", "//evil.com/x", "#top", "../x.html", ""])("ignores %j", (u) =>
    expect(appFilePathOf(u)).toBeNull(),
  );
});

describe("createTunnelFetch with appFiles", () => {
  it("loads relative files through papr_api as GET with no body", async () => {
    const callTool = vi.fn(async () => ({ structuredContent: { status: 200, body: "<h1>Findings</h1>", contentType: "text/html" } }));
    const real = vi.fn();
    const f = createTunnelFetch({ callTool: callTool as never, ref, appFiles: true }, real as never);
    const r = await f("./content/findings.html", { cache: "no-cache" });
    expect(await r.text()).toBe("<h1>Findings</h1>");
    expect(r.headers.get("content-type")).toBe("text/html");
    expect(callTool).toHaveBeenCalledWith("papr_api", { namespaceId: "ns1", slug: "app", method: "GET", path: "content/findings.html" });
    expect(real).not.toHaveBeenCalled();
  });
  it("leaves relative URLs alone when appFiles is off, and external URLs always", async () => {
    const callTool = vi.fn();
    const real = vi.fn(async () => new Response("x"));
    await createTunnelFetch({ callTool: callTool as never, ref }, real as never)("./content/x.html");
    await createTunnelFetch({ callTool: callTool as never, ref, appFiles: true }, real as never)("https://cdn.example/x.js");
    expect(callTool).not.toHaveBeenCalled();
    expect(real).toHaveBeenCalledTimes(2);
  });
  it("surfaces blocked files as errors", async () => {
    const callTool = vi.fn(async () => ({ structuredContent: { status: 403, body: { error: "not available to cards" } } }));
    const r = await createTunnelFetch({ callTool: callTool as never, ref, appFiles: true }, vi.fn() as never)("requirements.json");
    expect(r.status).toBe(403);
  });
});

describe("swapAppImages", () => {
  it("replaces relative SVG <img> with an inline data URL; leaves others alone; caches per file", async () => {
    const mk = (src: string) => {
      const a: Record<string, string> = { src };
      return { tagName: "IMG", getAttribute: (k: string) => a[k] ?? null, setAttribute: (k: string, v: string) => void (a[k] = v) };
    };
    const imgs = [mk("./assets/rr-mark.svg"), mk("https://x.com/y.svg"), mk("./assets/photo.png"), mk("assets/rr-mark.svg?v=2")];
    const doc = { readyState: "complete", documentElement: {}, querySelectorAll: () => imgs, addEventListener: vi.fn() };
    const win = { document: doc } as unknown as typeof globalThis; // no MutationObserver: initial scan only
    const callTool = vi.fn(async () => ({ structuredContent: { status: 200, body: "<svg xmlns='http://www.w3.org/2000/svg'/>" } }));
    swapAppImages(win, { callTool: callTool as never, ref });
    await new Promise((r) => setTimeout(r, 10));
    expect(imgs[0].getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
    expect(imgs[3].getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
    expect(imgs[1].getAttribute("src")).toBe("https://x.com/y.svg");
    expect(imgs[2].getAttribute("src")).toBe("./assets/photo.png");
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith("papr_api", { namespaceId: "ns1", slug: "app", method: "GET", path: "assets/rr-mark.svg" });
  });
});
