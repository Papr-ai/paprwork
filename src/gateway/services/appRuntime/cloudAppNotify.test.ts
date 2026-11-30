/**
 * papr.notify on apps.papr.ai: the host's /api/notify routes check the published kinds, raise the
 * same notice the desktop would, and only ever touch this app's notices for the signed-in visitor.
 */
import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { registerNotifyRoutes, type NotifyCaller } from "./cloudAppNotifyRoutes.js";

const metadata = JSON.stringify({ title: "CRM", notifications: { kinds: [
  { id: "deal.won", label: "A deal closed", level: "fyi" }, { id: "approval.needed", label: "Approval needed", level: "priority" }] } });
const caller: NotifyCaller = { token: "tok", userId: "u1", appId: "pub-app", appName: "CRM", metadata, namespaceId: "ns" };

async function serve(who: NotifyCaller | "signed-out" | null = caller) {
  const mem = vi.fn(async (_c: NotifyCaller, path: string, _m?: string, body?: unknown) => {
    if (path.startsWith("?")) return { notices: [
      { key: "app:pub-app:deal.won:1", kind: "deal.won", state: "open", source: { type: "app", id: "pub-app" } },
      { key: "app:pub-app:deal.won:2", kind: "deal.won", state: "done", source: { type: "app", id: "pub-app" } },
      { key: "app:other:x:1", kind: "x", state: "open", source: { type: "app", id: "other" } },
      { key: "chat.done:c1", kind: "chat.done", state: "open", source: { type: "agent", id: "pen" } }] };
    if (path === "/send") return { sent: (body as { to: string[] }).to };
    if (path === "/send/resolve") return { resolved: 2 };
    if (path === "/actions/claim") return { actions: [{ key: "app:pub-app:approval.needed:r1", kind: "approval.needed", action: "approve" }] };
    return { notice: {}, notices: [] };
  });
  const app = express();
  registerNotifyRoutes(app, { caller: async () => who, people: async () => [{ userId: "u1", name: "Me", email: "a@x" }, { userId: "u2", name: "Sam", email: "s@x" }], mem });
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/notify`;
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(`${base}/${path}`, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  return { call, mem, close: () => srv.close() };
}

describe("apps.papr.ai /api/notify: which org a notice lands in", () => {
  it("uses the app's workspace key acting as the visitor; falls back to the session if they can't act there", async () => {
    const { registerNotifyRoutes: reg } = await import("./cloudAppNotifyRoutes.js");
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const real = globalThis.fetch;
    let first = true;
    const fake = vi.fn(async (url: string, init: RequestInit) => {
      if (!String(url).includes("/v1/cloud/notices")) return real(url, init);
      calls.push({ url: String(url), headers: init.headers as Record<string, string> });
      if (first) { first = false; return new Response("{}", { status: 403 }); }
      return new Response(JSON.stringify({ notices: [] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fake);
    const app = express();
    reg(app, { caller: async () => ({ ...caller, apiKey: "ns-key" }), people: async () => [] });
    const srv = app.listen(0);
    await real(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/notify/list`);
    srv.close();
    vi.unstubAllGlobals();
    expect(calls[0].headers["X-API-Key"]).toBe("ns-key");
    expect(calls[0].url).toContain("external_user_id=u1");
    expect(calls[1].headers["X-Session-Token"]).toBe("tok");
    expect(calls[1].url).not.toContain("external_user_id");
  });
});

describe("apps.papr.ai /api/notify", () => {
  it("sends a declared kind to yourself as the same notice the desktop raises", async () => {
    const s = await serve();
    const r = await s.call("send", { kind: "approval.needed", key: "r1", title: "Approve Acme", needsAction: true, actions: [{ label: "Approve", id: "approve" }] });
    expect(r).toEqual({ status: 200, json: { sent: true, kind: "approval.needed", level: "priority", needsAction: true } });
    const notice = (s.mem.mock.calls[0][3] as { notice: Record<string, unknown> }).notice;
    expect(s.mem.mock.calls[0].slice(1, 3)).toEqual(["", "POST"]);
    expect(notice).toMatchObject({ key: "app:pub-app:approval.needed:r1", type: "condition", resolveGroup: "app:pub-app:item:r1",
      source: { type: "app", id: "pub-app", name: "CRM" }, actions: [{ label: "Approve", intent: "app:approve" }, { label: "Open", intent: "open" }] });
    s.close();
  });

  it("refuses an undeclared kind with the declared list; to: goes through /send", async () => {
    const s = await serve();
    const bad = await s.call("send", { kind: "nope", title: "x" });
    expect(bad.status).toBe(400);
    expect(String(bad.json.error)).toContain("declared: deal.won, approval.needed");
    const r = await s.call("send", { kind: "deal.won", title: "Acme closed", to: ["u2"] });
    expect(r.json).toMatchObject({ sent: true, to: ["u2"], kind: "deal.won", level: "fyi" });
    expect(s.mem.mock.calls[s.mem.mock.calls.length - 1]?.[1]).toBe("/send");
    s.close();
  });

  it("lists only this app's open notices, and marks only this app's keys", async () => {
    const s = await serve();
    const l = await s.call("list");
    expect((l.json.notices as { key: string }[]).map((n) => n.key)).toEqual(["app:pub-app:deal.won:1"]);
    await s.call("mark", { keys: ["app:pub-app:deal.won:1", "chat.done:c1", "app:other:x:1"], state: "done" });
    expect(s.mem.mock.calls[s.mem.mock.calls.length - 1]?.slice(1)).toEqual(["/mark", "POST", { keys: ["app:pub-app:deal.won:1"], state: "done" }]);
    s.close();
  });

  it("resolve clears the action item for everyone by its group; people marks you", async () => {
    const s = await serve();
    expect((await s.call("resolve", { key: "r1" })).json).toEqual({ resolved: true, teammates: 2 });
    expect(s.mem.mock.calls[s.mem.mock.calls.length - 1]?.slice(1)).toEqual(["/send/resolve", "POST", { group: "app:pub-app:item:r1" }]);
    expect((await s.call("people")).json.people).toEqual([{ userId: "u1", name: "Me", email: "a@x", me: true }, { userId: "u2", name: "Sam", email: "s@x", me: false }]);
    s.close();
  });

  it("claims presses made in Papr Work for this app, with the app's own keys", async () => {
    const s = await serve();
    expect((await s.call("actions/claim", {})).json).toEqual({ actions: [{ key: "r1", kind: "approval.needed", action: "approve" }] });
    expect(s.mem.mock.calls[s.mem.mock.calls.length - 1]?.slice(1)).toEqual(["/actions/claim", "POST", { appId: "pub-app" }]);
    s.close();
  });

  it("signed out is 401 and no access is 403; nothing reaches the notice list", async () => {
    const out = await serve("signed-out");
    expect((await out.call("list")).status).toBe(401);
    out.close();
    const denied = await serve(null);
    expect((await denied.call("send", { kind: "deal.won", title: "x" })).status).toBe(403);
    expect(denied.mem).not.toHaveBeenCalled();
    denied.close();
  });
});
