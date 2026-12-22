/**
 * apps.papr.ai Settings API: the same answers the desktop Settings screens get from the local
 * gateway, under /settings-api, made with the visitor's session (never a key in the browser).
 *
 *   POST /settings-api/rpc                 { type, payload } → { success, data?, error? }
 *        profile:get | profile:sync        Parse user (name, photo)
 *        account:phone-* | account:email-* | account:sessions-*   memory /v1/cloud/account/*
 *        team:* | billing:*                 Team and Billing tabs (cloudAppTeamBilling.ts)
 *   POST /settings-api/workspace           { workspaceId?, organizationId?, namespaceId? } → switch this
 *        browser's workspace/team; swaps the session cookie (cloudAppWorkspace.ts)
 *        vault:*                           API keys, straight in the cloud vault (cloudAppVault.ts)
 *   GET  /settings-api/api/cloud/vault/name-check   is a key name free (desktop path, same answer)
 *   POST /settings-api/api/vault/sync-key | pull-shared | ask-share   desktop mirror calls; the
 *        web has no mirror, so delete runs here and the rest answer "done"
 *   GET|PUT /settings-api/api/brand/workspace   memory /v1/cloud/metadata/brand (admins edit)
 *   POST    /settings-api/api/brand/import      fill the brand from a website
 *   GET     /settings-api/api/brand/suggestions none on the web (the steward runs on the desktop)
 *   /settings-api/api/connectors/*      sign in to services from the browser (cloudAppConnectors.ts)
 *   app:list | bundle:fetch-community-catalog, GET /api/mcp/servers   the /chat screen (cloudAppChatRpc.ts)
 *
 * Same message names as src/gateway/websocket/account.ts, so the Settings components run unchanged.
 */
import express, { type Express, type Request, type Response } from "express";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { runtimeFetch } from "./memoryRuntimeClient.js";
import type { DiscoverSessionReader } from "./cloudAppDiscoverPage.js";
import { runTeamBilling, selectedWorkspace } from "./cloudAppTeamBilling.js";
import { runVault, VaultError } from "./cloudAppVault.js";
import { listConnectors, registerConnectorRoutes } from "./cloudAppConnectors.js";
import { runChatRpc } from "./cloudAppChatRpc.js";
import { switchWebWorkspace, WorkspaceSwitchError } from "./cloudAppWorkspace.js";
import { buildSessionCookie, readCloudAppSessionFromCookie } from "./cloudAppHostCookies.js";
import { sameSite } from "./cloudAppChatRoutes.js";

type Row = Record<string, unknown>;
type Caller = { token: string; userId?: string };

const PARSE_URL = (process.env.PARSE_SERVER_URL ?? "https://server.papr.ai/parse").replace(/\/$/, "");
const PARSE_APP_ID = process.env.PARSE_APP_ID ?? "671e705a-f735-4ec0-8474-15899a475440";

/** An answer the Settings screens show as-is (same shape as the desktop's sendResponse). */
export class SettingsRpcError extends Error {
  constructor(message: string, public data: Row = {}) { super(message); }
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Memory error body → the message and code the Profile forms react to (phone_in_use, unavailable…). */
export function settingsErrorFromResponse(status: number, json: Row, what: string): SettingsRpcError {
  const detail = json.detail;
  if (detail && typeof detail === "object") {
    const d = detail as Row;
    return new SettingsRpcError(str(d.message) || `Couldn't update your ${what}.`, { ...d, code: str(d.code) || "error" });
  }
  if (status === 404) return new SettingsRpcError("This isn't available on this server yet.", { code: "unavailable" });
  if (status === 401 || status === 403) return new SettingsRpcError("Sign in to Papr first.", { code: "unauthorized" });
  return new SettingsRpcError(typeof detail === "string" ? detail : `Couldn't update your ${what}. Try again.`, { code: "error" });
}

async function memory(c: Caller, path: string, what: string, method = "GET", body?: unknown): Promise<Row> {
  const res = await runtimeFetch(`${getMemoryServerBaseUrl()}/v1/cloud${path}`, {
    method,
    headers: { "X-Session-Token": c.token, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, 20_000);
  const json = (await res.json().catch(() => ({}))) as Row;
  if (!res.ok) throw settingsErrorFromResponse(res.status, json, what);
  return json;
}

async function parseUser(token: string): Promise<Row> {
  const res = await runtimeFetch(`${PARSE_URL}/users/me`, {
    headers: { "X-Parse-Application-Id": PARSE_APP_ID, "X-Parse-Session-Token": token },
  }, 10_000);
  if (!res.ok) throw new SettingsRpcError("Couldn't load your profile.", { code: res.status === 401 ? "unauthorized" : "error" });
  return (await res.json()) as Row;
}

/** Parse user → the desktop's papr.getProfile() profile. */
export function toProfile(u: Row): Row {
  const image = (u.profileimage as Row | undefined)?.url ?? u.imageUrl ?? u.socialProfilePicURL;
  return {
    userId: str(u.objectId),
    email: str(u.email),
    displayName: str(u.displayName) || str(u.fullname) || undefined,
    profileImage: str(image) || undefined,
    authenticatedAt: "",
  };
}

const ACCOUNT: Record<string, (p: Row) => [path: string, method: string, body?: Row]> = {
  "account:phone-get": () => ["/account/phone", "GET"],
  "account:phone-start": (p) => ["/account/phone/start", "POST", { phone: str(p.phone), move: p.move === true }],
  "account:phone-verify": (p) => ["/account/phone/verify", "POST", { phone: str(p.phone), code: str(p.code), move: p.move === true }],
  "account:phone-remove": () => ["/account/phone", "DELETE"],
  "account:phone-hello": () => ["/account/phone/hello", "POST", {}],
  "account:email-get": () => ["/account/email", "GET"],
  "account:email-start": (p) => ["/account/email/start", "POST", { email: str(p.email), switch: p.switch === true }],
  "account:email-verify": (p) => ["/account/email/verify", "POST", { email: str(p.email), code: str(p.code), switch: p.switch === true }],
  "account:sessions-list": () => ["/account/sessions", "GET"],
  "account:sessions-end": (p) => [`/account/sessions/${encodeURIComponent(str(p.id))}`, "DELETE"],
  "account:sessions-others": () => ["/account/sessions/logout-others", "POST", {}],
};

export async function runSettingsRpc(c: Caller, type: string, p: Row): Promise<unknown> {
  if (type === "profile:get") return { success: true, profile: toProfile(await parseUser(c.token)) };
  // The desktop keeps a local copy of the profile; on the web the account is the only copy.
  if (type === "settings:get") {
    const p0 = toProfile(await parseUser(c.token));
    return { profile: { name: p0.displayName ?? "", email: p0.email, imageUrl: p0.profileImage ?? "" }, preferences: {} };
  }
  if (type === "profile:sync") {
    if (!c.userId) throw new SettingsRpcError("Sign in to Papr first.", { code: "unauthorized" });
    const { syncProfileToParse } = await import("../../../core/parse/paprProfileSync.js");
    const out = await syncProfileToParse({ sessionToken: c.token, userId: c.userId, name: str(p.name), imageUrl: str(p.imageUrl) });
    return { success: true, ...out };
  }
  // Team and Billing answer like the desktop IPC: { success, ... } and never throw.
  const teamBilling = await runTeamBilling(c, type, p);
  if (teamBilling) return teamBilling;
  if (type === "vault:context") {
    // Org labels for the key sheet's "<workspace> only" choice; the vault itself is per org.
    const ws = await selectedWorkspace(c).catch(() => null);
    return { organizationId: ws?.organizationId ?? null, isLocalVault: false, workspaceName: ws?.workspaceName ?? null };
  }
  if (type.startsWith("vault:")) {
    try {
      const out = await runVault(c, type, p);
      if (out !== null) return out;
    } catch (e) {
      if (e instanceof VaultError) throw new SettingsRpcError(e.message, { code: e.code });
      throw e;
    }
  }
  const chat = await runChatRpc(c, type);
  if (chat) return chat.data;
  const route = ACCOUNT[type];
  if (!route) throw new SettingsRpcError("Open Papr Work on your computer for this.", { code: "desktop_only" });
  if (type === "account:phone-start" && !str(p.phone)) throw new SettingsRpcError("Enter a phone number.", { code: "invalid_phone" });
  if (type === "account:email-start" && !str(p.email)) throw new SettingsRpcError("Enter your email.", { code: "invalid_email" });
  if (type.endsWith("verify") && !/^\d{6}$/.test(str(p.code))) throw new SettingsRpcError("Enter the 6-digit code.", { code: "wrong_code" });
  const [path, method, body] = route(p);
  const what = type.includes("phone") ? "phone number" : type.includes("email") ? "email" : "devices";
  return memory(c, path, what, method, body);
}

export function registerSettingsRoutes(app: Express, session: DiscoverSessionReader): void {
  const r = express.Router();
  r.use(express.json({ limit: "2mb" })); // a resized profile photo as a data URL
  r.use((req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    // Writes only from this site's own pages: another site can't switch your workspace, save keys
    // or start a connector sign-in with your cookie (CSRF). Same check as /chat-api.
    if (req.method !== "GET" && req.method !== "HEAD" && !sameSite(req)) { res.status(403).json({ success: false, error: "Not allowed from another site" }); return; }
    const token = session.getSessionToken(req);
    if (!token) { res.status(401).json({ success: false, error: "Sign in to see Settings" }); return; }
    (req as Request & { caller: Caller }).caller = { token, userId: session.getExternalUserId(req) };
    next();
  });
  const caller = (req: Request) => (req as Request & { caller: Caller }).caller;

  r.post("/rpc", (req, res) => {
    const b = (req.body ?? {}) as Row;
    void runSettingsRpc(caller(req), str(b.type), (b.payload as Row) ?? {})
      .then((data) => res.json({ success: true, data }))
      .catch((e: Error) => {
        if (!(e instanceof SettingsRpcError)) console.warn("[CloudAppHost] settings:", str(b.type), e.message.slice(0, 200));
        res.json({ success: false, error: e instanceof SettingsRpcError ? e.message : "Something went wrong. Try again.",
          data: e instanceof SettingsRpcError ? e.data : { code: "error" } });
      });
  });

  // Switch workspace/team: memory mints a session bound to the choice; this browser's cookie moves
  // to it (signed, same shape as /auth/callback) and the page reloads into the new workspace.
  r.post("/workspace", (req, res) => {
    const b = (req.body ?? {}) as Row;
    const c = caller(req);
    // End the old session only if this site signed it in: a desktop-bridge cookie holds the
    // desktop's own session, and ending it would sign Papr Work out.
    const endCurrent = readCloudAppSessionFromCookie(req.headers.cookie)?.webLogin === true;
    void switchWebWorkspace(c.token, { workspaceId: str(b.workspaceId), organizationId: str(b.organizationId), namespaceId: str(b.namespaceId) }, endCurrent)
      .then((out) => {
        const secure = req.protocol === "https" || req.headers["x-forwarded-proto"] === "https";
        res.append("Set-Cookie", buildSessionCookie(out.sessionToken, secure, c.userId, session.getSessionEmail(req)));
        res.json({ success: true, workspaceId: out.workspaceId, organizationId: out.organizationId, activeNamespaceId: out.namespaceId, name: out.name });
      })
      .catch((e: Error) => {
        if (!(e instanceof WorkspaceSwitchError)) console.warn("[CloudAppHost] settings workspace switch:", e.message.slice(0, 200));
        res.json({ success: false, error: e instanceof WorkspaceSwitchError ? e.message : "Couldn't switch workspace. Try again.",
          code: e instanceof WorkspaceSwitchError ? e.code : "error" });
      });
  });

  // The desktop Keys screen's mirror calls. The web has no local copy: name-check and delete go
  // to the vault, the rest are already done by the save itself.
  r.get("/api/cloud/vault/name-check", (req, res) => {
    void runVault(caller(req), "vault:name-check", { name: str(req.query.name), targetOrgId: str(req.query.target_org_id) })
      .then((out) => res.json(out)).catch(() => res.status(502).json({ error: "name check failed" }));
  });
  r.post("/api/vault/sync-key", (req, res) => {
    const b = (req.body ?? {}) as Row;
    if (b.mode !== "delete") { res.json({ result: { push: { conflicts: [] } } }); return; }
    void runVault(caller(req), "vault:delete", { name: str(b.name), vaultAudience: str(b.previousAudience), organizationId: str(b.targetOrgId) })
      .then(() => res.json({ result: { deleted: [str(b.name).toUpperCase()] } }))
      .catch((e: Error) => res.status(502).send(e.message));
  });
  r.post("/api/vault/pull-shared", (_req, res) => res.json({ upserted: 0 }));
  r.post("/api/vault/push", (_req, res) => res.json({ result: { conflicts: [] } }));
  r.post("/api/vault/ask-share", (_req, res) => res.status(404).json({ error: "Ask them in Papr Work on your computer." }));

  const brandFail = (res: Response, e: unknown) => {
    const err = e as Error & { data?: Row };
    const code = str(err.data?.code);
    res.status(code === "unauthorized" ? 403 : code === "unavailable" ? 404 : 502).json({ error: err.message });
  };
  r.get("/api/brand/workspace", (req, res) => {
    void memory(caller(req), "/metadata/brand", "brand")
      .then((b) => res.json({ brand: b.brand ?? null, canEdit: b.canEdit === true, updatedAt: b.updatedAt ?? null, source: "cloud" }))
      .catch((e) => brandFail(res, e));
  });
  r.put("/api/brand/workspace", (req, res) => {
    const brand = (req.body as Row | undefined)?.brand;
    if (!brand || typeof brand !== "object") { res.status(400).json({ error: "brand object required" }); return; }
    void (async () => {
      const { normalizeBrandTokens } = await import("../brandNormalize.js");
      const saved = await memory(caller(req), "/metadata/brand", "brand", "PUT",
        { brand: normalizeBrandTokens(brand), updatedAt: new Date().toISOString() });
      res.json({ brand: saved.brand ?? null, canEdit: true, updatedAt: saved.updatedAt ?? null });
    })().catch((e: Error) => {
      if (/admins/i.test(e.message) || str((e as SettingsRpcError).data?.code) === "unauthorized") {
        res.status(403).json({ error: "Only workspace admins can change the brand." });
      } else brandFail(res, e);
    });
  });
  r.post("/api/brand/import", (req, res) => {
    const url = (req.body as Row | undefined)?.url;
    if (typeof url !== "string" || !url.trim() || url.length > 2048) { res.status(400).json({ error: "url required" }); return; }
    void import("../brandImport.js")
      .then(({ importBrandFromUrl }) => importBrandFromUrl(url))
      .then((out) => res.json(out))
      .catch((e: Error) => res.status(422).json({ error: e.message }));
  });
  r.get("/api/brand/suggestions", (_req, res) => res.json({ suggestions: [] }));
  registerConnectorRoutes(r, caller);
  // The new-chat screen's tool pill: the same connectors, in the desktop /api/mcp/servers shape.
  r.get("/api/mcp/servers", (req, res) => {
    void listConnectors(caller(req))
      .then((list) => res.json({ servers: list.map((x) => ({ id: x.id, name: x.name, url: x.url, state: x.state, requiresClientId: x.needsSetup })) }))
      .catch(() => res.json({ servers: [] }));
  });
  // Nothing is installed on a website: no local copies, no local categories.
  r.get("/api/cloud/lineage", (_req, res) => res.json({ byAppId: {}, bySourceKey: {} }));
  const noCategories = { categories: [], byKey: {}, version: 0 };
  r.get("/api/apps/categories", (_req, res) => res.json(noCategories));
  r.post(/^\/api\/apps\/categories\/(sync|categorize|assign)$/, (_req, res) => res.json(noCategories));

  app.use("/settings-api", r);
}
