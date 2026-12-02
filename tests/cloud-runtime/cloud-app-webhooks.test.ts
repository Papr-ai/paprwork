import { readFile } from "node:fs/promises";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAppBackendManifest } from "../../src/gateway/services/appRuntime/appBackendManifest.js";
import {
  assertWebhookEntryAllowed,
  WEBHOOK_INLINE_BODY_MAX,
  withoutWebhookSecret,
  writeWebhookEnv,
} from "../../src/gateway/services/appRuntime/CloudAppBackendService.js";
import {
  flatQuery,
  forwardableHeaders,
  handlerHeaders,
  PER_HOOK_LIMIT,
  registerWebhookRoutes,
  resetWebhookRateLimitsForTests,
  type WebhookRouteDeps,
} from "../../src/gateway/services/appRuntime/cloudAppWebhookRoutes.js";
import { dbTokenCacheKey } from "../../src/gateway/services/appRuntime/dbTokenRuntimeCache.js";
import { isReservedCloudPathSegment } from "../../src/gateway/services/appRuntime/cloudAppHostContext.js";
import { runtimeAuthPayload } from "../../src/gateway/services/appRuntime/memoryRuntimeClient.js";

const base = { handler: "hook.py", runtime: "python" };
const manifest = (spec: Record<string, unknown>) =>
  parseAppBackendManifest({ version: 1, actions: { "sf-sync": { ...base, ...spec } } });

describe("manifest webhook", () => {
  it("parses a signed webhook with defaults", () => {
    const m = manifest({ webhook: { verify: { type: "github", key: "HOOK_SECRET" } } });
    expect(m.actions["sf-sync"].webhook).toEqual({ methods: ["POST"], verify: { type: "github", key: "HOOK_SECRET" } });
  });

  it("requires a signature", () => {
    expect(() => manifest({ webhook: {} })).toThrow(/must be signed/);
    expect(() => manifest({ webhook: { verify: { type: "none", key: "HOOK_SECRET" } } })).toThrow(/type must be/);
  });

  it("rejects unknown fields instead of ignoring them", () => {
    expect(() => manifest({ webhook: { verify: { type: "github", key: "HOOK_SECRET" }, public: true } })).toThrow(/unknown field/);
    expect(() => manifest({ webhook: { verify: { type: "github", key: "HOOK_SECRET", header: "x" } } })).toThrow(/unknown field/);
  });

  it("refuses token headers that carry Papr credentials", () => {
    for (const header of ["cookie", "X-API-Key", "x-session-token", "x-cloud-app-host-key"]) {
      expect(() => manifest({ webhook: { verify: { type: "token", key: "HOOK_SECRET", header } } })).toThrow(/custom header/);
    }
  });

  it("refuses webhooks mixed with caller-only settings", () => {
    const verify = { type: "github", key: "HOOK_SECRET" };
    expect(() => manifest({ acl: "members", webhook: { verify } })).toThrow(/no signed-in caller/);
    expect(() => manifest({ runsOn: "mac", webhook: { verify } })).toThrow(/cloud/);
    expect(() => manifest({ keys: ["HOOK_SECRET"], webhook: { verify } })).toThrow(/never hands it/);
  });

  it("declares the secret as a vault key so publish lists it", async () => {
    const { collectBackendManifestKeyNames } = await import(
      "../../src/gateway/services/appRuntime/appBackendManifest.js"
    );
    const m = manifest({ keys: ["SF_CLIENT_ID"], webhook: { verify: { type: "token", key: "HOOK_SECRET", header: "x-hook-token" } } });
    expect(collectBackendManifestKeyNames(m).sort()).toEqual(["HOOK_SECRET", "SF_CLIENT_ID"]);
  });
});

describe("webhook entry rules", () => {
  it("webhook actions cannot be called through /api/app/backend", () => {
    expect(() => assertWebhookEntryAllowed("sf-sync", true, false)).toThrow(/only runs from a signed request/);
  });
  it("/hooks cannot run ordinary actions", () => {
    expect(() => assertWebhookEntryAllowed("export", false, true)).toThrow(/not found/);
  });
  it("matching entry points pass", () => {
    expect(() => assertWebhookEntryAllowed("sf-sync", true, true)).not.toThrow();
    expect(() => assertWebhookEntryAllowed("export", false, false)).not.toThrow();
  });
});

describe("request shaping", () => {
  it("never forwards Papr credentials", () => {
    const h = forwardableHeaders({
      cookie: "papr_session=abc",
      "x-api-key": "k",
      "x-session-token": "s",
      "x-cloud-app-host-key": "h",
      "x-forwarded-for": "1.2.3.4",
      "x-hub-signature-256": "sha256=aa",
      "content-type": "application/json",
    });
    expect(h).toEqual({ "x-hub-signature-256": "sha256=aa", "content-type": "application/json" });
  });

  it("hides bearer and token secrets from the handler", () => {
    expect(handlerHeaders({ authorization: "Bearer s", "x-a": "1" })).toEqual({ "x-a": "1" });
    const hook = { method: "POST", headers: { "x-hook-token": "s", "x-a": "1" }, query: { token: "s", id: "7" }, body: Buffer.from("") };
    const out = withoutWebhookSecret(hook, { type: "token", key: "K", header: "x-hook-token", query: "token" });
    expect(out.headers).toEqual({ "x-a": "1" });
    expect(out.query).toEqual({ id: "7" });
  });

  it("flattens query and drops arrays", () => {
    expect(flatQuery({ a: "1", b: ["x", "y"] as unknown as string })).toEqual({ a: "1" });
  });

  it("writes the body to a private file and inlines small bodies", async () => {
    const env: Record<string, string> = {};
    const dir = await writeWebhookEnv(env, { method: "POST", headers: {}, query: {}, body: Buffer.from('{"a":1}'), deliveryId: "d1" });
    expect(await readFile(env.PAPR_WEBHOOK_BODY_FILE, "utf8")).toBe('{"a":1}');
    expect(env.PAPR_WEBHOOK_BODY).toBe('{"a":1}');
    expect(env.PAPR_WEBHOOK_DELIVERY_ID).toBe("d1");
    expect(dir).toContain("papr-hook-");

    const big: Record<string, string> = {};
    await writeWebhookEnv(big, { method: "POST", headers: {}, query: {}, body: Buffer.alloc(WEBHOOK_INLINE_BODY_MAX + 1, 97) });
    expect(big.PAPR_WEBHOOK_BODY).toBeUndefined();
    expect(big.PAPR_WEBHOOK_BODY_BYTES).toBe(String(WEBHOOK_INLINE_BODY_MAX + 1));
  });
});

describe("grant isolation", () => {
  it("is sent to memory and keeps caches separate from visitors", () => {
    const visitor = { namespaceId: "ns", slug: "board" };
    const hook = { ...visitor, webhookGrant: "pwg1.x.y" };
    expect(runtimeAuthPayload(hook).webhookGrant).toBe("pwg1.x.y");
    expect(runtimeAuthPayload(visitor).webhookGrant).toBeUndefined();
    expect(dbTokenCacheKey(hook, "d-1")).not.toBe(dbTokenCacheKey(visitor, "d-1"));
  });

  it("reserves /hooks so no app slug path can shadow it", () => {
    expect(isReservedCloudPathSegment("hooks")).toBe(true);
  });
});

// ── route (in-process express, memory + runner stubbed) ────────────────────

const VERIFIED = {
  grant: "pwg1.claims.sig",
  duplicate: false,
  inFlight: false,
  deliveryId: "d-1",
  orgId: "org",
  namespaceId: "ns1",
  userId: "pub",
  appId: "app-1",
};

async function serve(deps: WebhookRouteDeps): Promise<{ url: string; close: () => void }> {
  const app = express();
  app.set("trust proxy", 1);
  registerWebhookRoutes(app, deps);
  app.use(express.json()); // proves the raw route is unaffected by a later parser
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

describe("POST /hooks/:ns/:slug/:action", () => {
  let srv: { url: string; close: () => void };
  const verify = vi.fn();
  const complete = vi.fn();
  const run = vi.fn();

  beforeEach(async () => {
    resetWebhookRateLimitsForTests();
    verify.mockReset().mockResolvedValue({ ok: true, result: VERIFIED });
    complete.mockReset().mockResolvedValue(undefined);
    run.mockReset().mockResolvedValue({ stdout: '{"synced":3}', stderr: "", exitCode: 0 });
    srv = await serve({ verify, complete, run });
  });
  afterEach(() => srv.close());

  const post = (path: string, body = '{"id":"006"}', headers: Record<string, string> = {}) =>
    fetch(`${srv.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "papr_session=secret", ...headers },
      body,
    });

  it("verifies the exact raw bytes, runs with the grant, and acks", async () => {
    const raw = '{ "id" : "006",  "spacing": "kept" }';
    const res = await post("/hooks/ns1/board/sf-sync?x=1", raw, { "x-hub-signature-256": "sha256=aa" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ synced: 3 });

    const v = verify.mock.calls[0][0];
    expect(v.body.toString()).toBe(raw);
    expect(v.headers.cookie).toBeUndefined();
    expect(v.headers["x-hub-signature-256"]).toBe("sha256=aa");
    expect(v.query).toEqual({ x: "1" });

    const r = run.mock.calls[0][0];
    expect(r.auth).toEqual({ namespaceId: "ns1", slug: "board", webhookGrant: VERIFIED.grant });
    expect(r.webhook.deliveryId).toBe("d-1");
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(VERIFIED.grant, true));
  });

  it("refuses a bad signature without running anything", async () => {
    verify.mockResolvedValue({ ok: false, status: 401 });
    const res = await post("/hooks/ns1/board/sf-sync");
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Unauthorized");
    expect(run).not.toHaveBeenCalled();
  });

  it("maps unexpected memory errors to 503, never leaking detail", async () => {
    verify.mockResolvedValue({ ok: false, status: 500 });
    expect((await post("/hooks/ns1/board/sf-sync")).status).toBe(503);
    verify.mockRejectedValue(new Error("secret internal detail"));
    const res = await post("/hooks/ns1/board/sf-sync");
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("secret");
  });

  it("acks duplicates without re-running and asks in-flight retries to wait", async () => {
    verify.mockResolvedValue({ ok: true, result: { ...VERIFIED, duplicate: true } });
    expect(await (await post("/hooks/ns1/board/sf-sync")).json()).toEqual({ ok: true, duplicate: true });
    verify.mockResolvedValue({ ok: true, result: { ...VERIFIED, inFlight: true } });
    expect((await post("/hooks/ns1/board/sf-sync")).status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  it("returns 500 without stderr when the handler fails, and releases the delivery", async () => {
    run.mockResolvedValue({ stdout: "", stderr: "Traceback: token=abc", exitCode: 1 });
    const res = await post("/hooks/ns1/board/sf-sync");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Handler failed");
    await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(VERIFIED.grant, false));
  });

  it("404s malformed paths and 405s other methods before calling memory", async () => {
    expect((await post("/hooks/ns1/Bad_Slug/sf-sync")).status).toBe(404);
    expect((await post("/hooks/ns1/board/../x")).status).toBe(404);
    expect((await fetch(`${srv.url}/hooks/ns1/board/sf-sync`, { method: "DELETE" })).status).toBe(405);
    expect(verify).not.toHaveBeenCalled();
  });

  it("413s bodies over 1 MB", async () => {
    const res = await post("/hooks/ns1/board/sf-sync", "a".repeat(1024 * 1024 + 1));
    expect(res.status).toBe(413);
    expect(verify).not.toHaveBeenCalled();
  });

  it("rate-limits one hook", async () => {
    verify.mockResolvedValue({ ok: false, status: 401 });
    let last = 0;
    for (let i = 0; i <= PER_HOOK_LIMIT; i++) last = (await post("/hooks/ns1/board/sf-sync", "")).status;
    expect(last).toBe(429);
  });
});
