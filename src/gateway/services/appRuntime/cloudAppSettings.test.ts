/**
 * apps.papr.ai Settings: the page, its routes, and the messages the desktop Settings screens send.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { buildDiscoverHtml } from "./cloudAppDiscoverHtml.js";
import { isReservedCloudPathSegment } from "./cloudAppHostContext.js";
import { registerSettingsRoutes, runSettingsRpc, settingsErrorFromResponse, toProfile } from "./cloudAppSettingsRoutes.js";

const runtimeFetch = vi.hoisted(() => vi.fn());
vi.mock("./memoryRuntimeClient.js", () => ({ runtimeFetch }));
vi.mock("../../utils/cloudApiClient.js", () => ({ getMemoryServerBaseUrl: () => "https://mem.test" }));

const json = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const caller = { token: "r:tok", userId: "u1" };
afterEach(() => runtimeFetch.mockReset());

describe("Settings page", () => {
  it("renders the Settings mount, its bundle, and is never indexed", () => {
    const html = buildDiscoverHtml({ view: "settings", apps: [], mine: null, focusedIsPublic: true, signedIn: true, publicBaseUrl: "https://apps.papr.ai" });
    expect(html).toContain('id="settings-root"');
    expect(html).toContain("/settings/_/settings.js");
    expect(html).toContain("/settings/_/settings.css");
    expect(html).toContain('<meta name="robots" content="noindex">');
    // Signed in, Settings is reached from the rail's avatar card (ui/web/shell), not a header menu.
    expect(html).toContain('id="rail-root"');
    expect(html).toContain('src="/settings/_/shell.js"');
  });

  it("renders the Chat mount, its bundle, behind the rail and never indexed", () => {
    const html = buildDiscoverHtml({ view: "chat", apps: [], mine: null, focusedIsPublic: true, signedIn: true, publicBaseUrl: "https://apps.papr.ai" });
    expect(html).toContain('id="chat-root"');
    expect(html).toContain("/chat/_/chat.js");
    expect(html).toContain("/chat/_/chat.css");
    expect(html).toContain('data-view="chat"');
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(isReservedCloudPathSegment("chat")).toBe(true);
    expect(isReservedCloudPathSegment("chat-api")).toBe(true);
  });

  it("reserves /settings and /settings-api so no app slug can take them", () => {
    expect(isReservedCloudPathSegment("settings")).toBe(true);
    expect(isReservedCloudPathSegment("settings-api")).toBe(true);
  });
});

describe("Settings messages", () => {
  it("account messages go to memory with the visitor's session", async () => {
    runtimeFetch.mockResolvedValue(json(200, { phone: "+15551234567", verified: false }));
    const out = await runSettingsRpc(caller, "account:phone-start", { phone: " +15551234567 ", move: true });
    expect(out).toEqual({ phone: "+15551234567", verified: false });
    const [url, init] = runtimeFetch.mock.calls[0];
    expect(url).toBe("https://mem.test/v1/cloud/account/phone/start");
    expect(init.method).toBe("POST");
    expect(init.headers["X-Session-Token"]).toBe("r:tok");
    expect(JSON.parse(init.body)).toEqual({ phone: "+15551234567", move: true });
  });

  it("ending a device uses its id in the path", async () => {
    runtimeFetch.mockResolvedValue(json(200, { ended: true }));
    await runSettingsRpc(caller, "account:sessions-end", { id: "abc/def" });
    expect(runtimeFetch.mock.calls[0][0]).toBe("https://mem.test/v1/cloud/account/sessions/abc%2Fdef");
    expect(runtimeFetch.mock.calls[0][1].method).toBe("DELETE");
  });

  it("memory's structured errors keep their code, so the form can react", async () => {
    runtimeFetch.mockResolvedValue(json(409, { detail: { code: "phone_in_use", message: "That number is on another account.", maskedEmail: "a***@x.com" } }));
    await expect(runSettingsRpc(caller, "account:phone-verify", { phone: "+1", code: "123456" }))
      .rejects.toMatchObject({ message: "That number is on another account.", data: { code: "phone_in_use", maskedEmail: "a***@x.com" } });
  });

  it("bad input never reaches the server", async () => {
    await expect(runSettingsRpc(caller, "account:email-verify", { email: "a@b.c", code: "12" })).rejects.toMatchObject({ data: { code: "wrong_code" } });
    await expect(runSettingsRpc(caller, "account:phone-start", {})).rejects.toMatchObject({ data: { code: "invalid_phone" } });
    expect(runtimeFetch).not.toHaveBeenCalled();
  });

  it("anything the web can't do yet says so instead of failing silently", async () => {
    await expect(runSettingsRpc(caller, "chat:create", {})).rejects.toMatchObject({ data: { code: "desktop_only" } });
  });

  it("a server without the route reads as unavailable; a dead session as unauthorized", () => {
    expect(settingsErrorFromResponse(404, {}, "email").data.code).toBe("unavailable");
    expect(settingsErrorFromResponse(401, {}, "email").data.code).toBe("unauthorized");
  });

  it("the Parse user becomes the desktop's profile shape", () => {
    expect(toProfile({ objectId: "u1", email: "a@b.c", fullname: "Ada", profileimage: { url: "https://x/p.png" } }))
      .toEqual({ userId: "u1", email: "a@b.c", displayName: "Ada", profileImage: "https://x/p.png", authenticatedAt: "" });
  });
});

describe("Settings routes", () => {
  const serve = async (token?: string) => {
    const app = express();
    registerSettingsRoutes(app, { getSessionToken: () => token, getExternalUserId: () => "u1", getSessionEmail: () => undefined });
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, close: () => server.close() };
  };

  it("signed out: 401, nothing sent to memory", async () => {
    const s = await serve(undefined);
    const res = await fetch(`${s.base}/settings-api/api/brand/workspace`);
    s.close();
    expect(res.status).toBe(401);
    expect(runtimeFetch).not.toHaveBeenCalled();
  });

  it("writes only from this site: another site gets 403 before anything reaches memory", async () => {
    const s = await serve("tok");
    const post = (path: string, h: Record<string, string>) => fetch(`${s.base}/settings-api${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify({ type: "vault:list", payload: {} }) });
    const cross = await Promise.all([
      post("/workspace", { "sec-fetch-site": "cross-site" }),
      post("/rpc", { "sec-fetch-site": "same-site" }),
      post("/api/connectors/linear/connect", { origin: "https://evil.example" }),
    ]);
    const read = await fetch(`${s.base}/settings-api/api/brand/workspace`, { headers: { "sec-fetch-site": "cross-site" } });
    s.close();
    expect(cross.map((r) => r.status)).toEqual([403, 403, 403]);
    expect(read.status).not.toBe(403); // reads: CORS already hides the answer
  });

  it("brand: reads the workspace brand and whether you can edit it", async () => {
    runtimeFetch.mockResolvedValue(json(200, { brand: { name: "Acme" }, canEdit: false, updatedAt: "t" }));
    const s = await serve("r:tok");
    const body = await (await fetch(`${s.base}/settings-api/api/brand/workspace`)).json();
    s.close();
    expect(body).toEqual({ brand: { name: "Acme" }, canEdit: false, updatedAt: "t", source: "cloud" });
    expect(runtimeFetch.mock.calls[0][0]).toBe("https://mem.test/v1/cloud/metadata/brand");
  });

  it("brand: a member who isn't an admin gets the plain admin message", async () => {
    runtimeFetch.mockResolvedValue(json(403, { detail: "Only workspace admins can change the brand." }));
    const s = await serve("r:tok");
    const res = await fetch(`${s.base}/settings-api/api/brand/workspace`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ brand: { name: "Acme" } }),
    });
    s.close();
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: string }).error).toBe("Only workspace admins can change the brand.");
  });

  it("rpc answers in the desktop gateway's shape", async () => {
    runtimeFetch.mockResolvedValue(json(200, { sessions: [] }));
    const s = await serve("r:tok");
    const body = await (await fetch(`${s.base}/settings-api/rpc`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "account:sessions-list" }),
    })).json();
    s.close();
    expect(body).toEqual({ success: true, data: { sessions: [] } });
  });
});
