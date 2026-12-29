import { afterEach, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { once } from "node:events";
import { appExists, clearAppExistsCache, errorReason, logResponseKind, missingApp, separateMcpRoutes } from "./hostResponsePolicy.js";

let server: Server;
let base: string;
const realFetch = globalThis.fetch;
const memory = vi.fn<(url: string) => Promise<Response>>();
beforeEach(async () => {
  clearAppExistsCache();
  memory.mockReset();
  vi.stubEnv("PAPR_MCP_RESOURCE_URL", "https://apps-dev.example/mcp");
  vi.stubEnv("PAPR_CLOUD_APP_PUBLIC_URL", "https://apps-dev.example");
  vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
    String(url).includes("/v1/cloud/apps/exists/") ? memory(String(url)) : realFetch(url, init));
  const app = express();
  app.use(logResponseKind);
  for (const path of ["/.well-known/oauth-protected-resource", "/oauth/mcp/callback", "/open"]) {
    app.get(path, (_, res) => { res.send("connector"); });
  }
  app.use(separateMcpRoutes);
  app.get("/:ns/:slug", async (req, res) => {
    if (!(await appExists(req.params.ns, req.params.slug))) return missingApp(res);
    res.locals.responseKind = "access_gate";
    res.send("sign in");
  });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(() => { server.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const status = (s: number) => Promise.resolve(new Response(s === 200 ? '{"exists":true}' : "", { status: s }));

it("404s only when nothing is published; a private app keeps its sign-in page; never logs path or query", async () => {
  const logs = vi.spyOn(console, "info").mockImplementation(() => {});
  memory.mockImplementation((url) => status(url.includes("/phpinfo") ? 404 : 200));
  for (let i = 0; i < 2; i++) {
    const r = await realFetch(base + "/_profiler/phpinfo?t=private-query");
    expect(r.status).toBe(404);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.text()).toBe("Not found");
  }
  const r = await realFetch(base + "/ns-1/private-plan");
  expect(r.status).toBe(200);
  expect(await r.text()).toBe("sign in");
  expect(memory).toHaveBeenCalledTimes(2); // second scanner hit served from the negative cache
  expect(JSON.stringify(logs.mock.calls)).not.toMatch(/phpinfo|private-/);
  expect(logs.mock.calls.map(([v]) => JSON.parse(v).response_kind)).toEqual(["not_found", "not_found", "access_gate"]);
});

it("fails open to the sign-in page and never caches memory errors", async () => {
  memory.mockRejectedValueOnce(new Error("down")).mockImplementationOnce(() => status(503)).mockImplementation(() => status(404));
  expect(await appExists("ns", "real-app")).toBe(true);
  expect(await appExists("ns", "real-app")).toBe(true);
  expect(await appExists("ns", "real-app")).toBe(false);
  expect(memory).toHaveBeenCalledTimes(3);
});

it("keeps discovery, callback and open, without routing MCP misses to tenants", async () => {
  for (const path of ["/.well-known/oauth-protected-resource", "/oauth/mcp/callback", "/open"]) {
    expect(await (await realFetch(base + path)).text()).toBe("connector");
  }
  expect((await realFetch(base + "/mcp/unregistered")).status).toBe(404);
  const reject = vi.fn();
  const next = vi.fn();
  const res = { locals: {}, status: reject.mockReturnThis(), set: reject, type: reject, send: reject };
  const req = (host: string) => ({ get: () => host, path: "/test/app" });
  separateMcpRoutes(req("MCP.PAPR.AI:443") as never, res as never, next);
  expect(next).not.toHaveBeenCalled();
  expect(reject).toHaveBeenCalledWith(404);
  separateMcpRoutes(req("apps-dev.example") as never, res as never, next);
  expect(next).toHaveBeenCalledOnce();
  expect(memory).not.toHaveBeenCalled();
});

it("5xx logs carry the error's fixed prefix only, never the echoed body or ids", () => {
  expect(errorReason({ error: 'Runtime file-url failed (403): {"detail":"secret-ish"}' })).toBe("Runtime file-url failed (403)");
  expect(errorReason({ error: "Resolve app failed (401)" })).toBe("Resolve app failed (401)");
  expect(errorReason({ error: "no row 0123456789abcdef0123 here" })).toBe("no row # here");
  expect(errorReason({ ok: false })).toBeUndefined();
  expect(errorReason("x")).toBeUndefined();
});
