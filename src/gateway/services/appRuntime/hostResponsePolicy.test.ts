import { afterEach, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { once } from "node:events";
import { resolvePublishedApp } from "./cloudAppPublishClient.js";
import { logResponseKind, missingApp, resolveGate, separateMcpRoutes } from "./hostResponsePolicy.js";

vi.mock("./cloudAppPublishClient.js", () => ({ resolvePublishedApp: vi.fn() }));
const resolve = vi.mocked(resolvePublishedApp);
let server: Server;
let base: string;
beforeEach(async () => {
  resolve.mockReset();
  vi.stubEnv("PAPR_MCP_RESOURCE_URL", "https://apps-dev.example/mcp");
  vi.stubEnv("PAPR_CLOUD_APP_PUBLIC_URL", "https://apps-dev.example");
  const app = express();
  app.use(logResponseKind);
  for (const path of ["/.well-known/oauth-protected-resource", "/oauth/mcp/callback", "/open"]) {
    app.get(path, (_, res) => { res.send("connector"); });
  }
  app.use(separateMcpRoutes);
  app.get("/:ns/:slug", async (req, res) => {
    const app = await resolveGate(req.params.ns, req.params.slug, req.get("x-session-token"));
    if (!app) return missingApp(res);
    res.locals.responseKind = "access_gate";
    res.send("sign in");
  });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(() => { server.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("separates a hidden/missing app from a published gate; never logs path, token or query", async () => {
  const logs = vi.spyOn(console, "info").mockImplementation(() => {});
  resolve.mockResolvedValueOnce(null).mockResolvedValueOnce({ visibility: "team" } as never);
  for (let i = 0; i < 2; i++) {
    const r = await fetch(base + "/test/opaque-slug?t=private-query");
    expect(r.status).toBe(404);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.text()).toBe("Not found");
  }
  expect(resolve).toHaveBeenCalledTimes(1);
  const r = await fetch(base + "/test/opaque-slug", { headers: { "x-session-token": "private-session" } });
  expect(await r.text()).toBe("sign in");
  expect(JSON.stringify(logs.mock.calls)).not.toMatch(/opaque-slug|private-/);
  expect(logs.mock.calls.map(([v]) => JSON.parse(v).response_kind)).toEqual(["not_found", "not_found", "access_gate"]);
});

it("does not cache errors as missing or share authenticated misses", async () => {
  resolve.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue(null);
  await expect(resolveGate("test", "retry")).rejects.toThrow("unavailable");
  await resolveGate("test", "retry", "session");
  await resolveGate("test", "retry");
  expect(resolve).toHaveBeenCalledTimes(3);
});

it("keeps discovery, callback and open, without routing MCP misses to tenants", async () => {
  for (const path of ["/.well-known/oauth-protected-resource", "/oauth/mcp/callback", "/open"]) {
    expect(await (await fetch(base + path)).text()).toBe("connector");
  }
  expect((await fetch(base + "/mcp/unregistered")).status).toBe(404);
  const reject = vi.fn();
  const next = vi.fn();
  const res = { locals: {}, status: reject.mockReturnThis(), set: reject, type: reject, send: reject };
  const req = (host: string) => ({ get: () => host, path: "/test/app" });
  separateMcpRoutes(req("MCP.PAPR.AI:443") as never, res as never, next);
  expect(next).not.toHaveBeenCalled();
  expect(reject).toHaveBeenCalledWith(404);
  separateMcpRoutes(req("apps-dev.example") as never, res as never, next);
  expect(next).toHaveBeenCalledOnce();
  expect(resolve).not.toHaveBeenCalled();
});
