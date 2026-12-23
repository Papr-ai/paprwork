/**
 * apps.papr.ai Settings › Connectors: sign in to Linear, Notion, Google… from the browser.
 *
 * The sign-in is the server one the desktop already uses for team connections (mcpServerSignIn):
 * memory owns state + PKCE, the provider returns to <this host>/oauth/callback, and the token lands
 * in the vault as MCP_<ID>_OAUTH. Papr Work picks it up on its next start (restoreAll → claim).
 * Listing reads the vault, so connections made on the desktop earlier show here too.
 *
 *   GET  /settings-api/api/connectors                    catalog + state for this caller
 *   POST /settings-api/api/connectors/:id/connect        → { sessionId, authorizeUrl }
 *   GET  /settings-api/api/connectors/sessions/:sid      → { status, error? }
 *   POST /settings-api/api/connectors/:id/disconnect     delete your sign-in from the vault
 */
import type { Request, Response, Router } from "express";
import { BUILTIN_MCP_SERVERS, mcpCredentialKeyName } from "../mcp/mcpServerCatalog.js";
import { McpServerSignIn, ServerSignInError, type CloudFetch } from "../mcp/mcpServerSignIn.js";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { getCloudAppPublicBaseUrl } from "./CloudAppPreviewService.js";
import { runtimeFetch } from "./memoryRuntimeClient.js";

type Row = Record<string, unknown>;
export interface ConnectorCaller { token: string; userId?: string }
export interface WebConnector {
  id: string; name: string; url: string; description?: string; category?: string;
  state: "connected" | "needs_reauth" | "disconnected";
  /** A teammate's sign-in shared with you (you can't disconnect it). */
  shared: boolean;
  /** Needs an admin to register a client first (set up in Papr Work). */
  needsSetup: boolean;
}

export class ConnectorError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const ID = /^[a-z][a-z0-9-]{0,30}$/;
const KEY = /^MCP_(.+)_OAUTH$/;

export function memoryCloud(c: ConnectorCaller): CloudFetch {
  return (path, init) => runtimeFetch(`${getMemoryServerBaseUrl()}${path}`, {
    method: init?.method ?? "GET",
    headers: { "X-Session-Token": c.token, ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }, 20_000);
}

async function json(res: Response | globalThis.Response): Promise<Row> {
  const r = res as globalThis.Response;
  const body = (await r.json().catch(() => ({}))) as Row;
  if (r.status === 401 || r.status === 403) throw new ConnectorError("Sign in to Papr again.", 401);
  if (!r.ok) throw new ConnectorError(s(body.detail) || "Couldn't reach Papr. Try again.", 502);
  return body;
}

/** Built-in services + any other sign-in in the vault (custom servers added on the desktop). */
export async function listConnectors(c: ConnectorCaller, cloud: CloudFetch = memoryCloud(c)): Promise<WebConnector[]> {
  const [keys, conns] = await Promise.all([
    json(await cloud("/v1/cloud/vault/keys?scope=context")).then((o) => (o.keys as Row[]) ?? []),
    cloud("/v1/cloud/oauth/connections").then(json).then((o) => (o.connections as Row[]) ?? []).catch(() => [] as Row[]),
  ]);
  const byKey = new Map(keys.map((k) => [s(k.name).toUpperCase(), k]));
  const status = new Map(conns.map((x) => [s(x.serverId), s(x.status)]));
  const me = (c.userId ?? "").toLowerCase();
  const view = (id: string, k: Row | undefined) => ({
    state: (!k ? "disconnected" : status.get(id) === "needs_reauth" ? "needs_reauth" : "connected") as WebConnector["state"],
    shared: Boolean(k && s(k.ownerUserId) && s(k.ownerUserId).toLowerCase() !== me),
  });
  const out: WebConnector[] = BUILTIN_MCP_SERVERS.map((d) => ({
    id: d.id, name: d.name, url: d.url, description: d.description, category: d.category,
    needsSetup: Boolean(d.requiresClientId && !d.clientId),
    ...view(d.id, byKey.get(mcpCredentialKeyName(d.id))),
  }));
  const known = new Set(out.map((d) => mcpCredentialKeyName(d.id)));
  for (const [name, k] of byKey) {
    const m = KEY.exec(name);
    if (!m || known.has(name)) continue;
    const id = m[1].toLowerCase().replace(/_/g, "-");
    const label = id.replace(/(^|-)([a-z])/g, (_x, sep: string, ch: string) => (sep ? " " : "") + ch.toUpperCase());
    out.push({ id, name: label, url: "", category: "Custom", needsSetup: false, ...view(id, k) });
  }
  return out;
}

/**
 * Client ids from dynamic registration, per callback URL + service, so each connect doesn't
 * register a new client. Read back from the authorize URL; each request gets its own sign-in
 * object (its cloud calls carry that visitor's session).
 */
const registered = new Map<string, string>();
function signInFor(redirectUri: string, cloud: CloudFetch): McpServerSignIn {
  return new McpServerSignIn({ redirectUri, cloud, orgClientId: async (id) => registered.get(`${redirectUri} ${id}`) ?? null });
}
function remember(redirectUri: string, id: string, authorizeUrl: string): void {
  try {
    const cid = new URL(authorizeUrl).searchParams.get("client_id");
    if (cid && registered.size < 500) registered.set(`${redirectUri} ${id}`, cid);
  } catch { /* not a URL: nothing to remember */ }
}

export async function startConnector(c: ConnectorCaller, id: string, publicBase: string, cloud: CloudFetch = memoryCloud(c)) {
  const def = BUILTIN_MCP_SERVERS.find((d) => d.id === id);
  if (!def) throw new ConnectorError("Connect this one in Papr Work on your computer.", 404);
  if (def.requiresClientId && !def.clientId) {
    throw new ConnectorError(`${def.name} needs a one-time setup by an admin in Papr Work before anyone can connect.`, 412);
  }
  // The provider must send people back to this host; memory checks the same callback.
  const redirectUri = `${publicBase.replace(/\/$/, "")}/oauth/callback`;
  try {
    const out = await signInFor(redirectUri, cloud).start(def, { audience: "user", origin: "cloud" });
    if (!def.clientId) remember(redirectUri, def.id, out.authorizeUrl);
    return out;
  } catch (e) {
    if (e instanceof ServerSignInError) throw new ConnectorError(e.message, e.status);
    throw new ConnectorError(`Couldn't start signing in to ${def.name}. Try again.`, 502);
  }
}

export function registerConnectorRoutes(r: Router, caller: (req: Request) => ConnectorCaller): void {
  const fail = (res: Response, e: unknown) => {
    const err = e instanceof ConnectorError ? e : new ConnectorError("Something went wrong. Try again.", 502);
    if (!(e instanceof ConnectorError)) console.warn("[CloudAppHost] connectors:", (e as Error)?.message?.slice(0, 200));
    res.status(err.status).json({ error: err.message });
  };
  const idOf = (req: Request) => {
    const id = s(req.params.id).toLowerCase();
    if (!ID.test(id)) throw new ConnectorError("Unknown service.", 404);
    return id;
  };
  r.get("/api/connectors", (req, res) => {
    void listConnectors(caller(req)).then((servers) => res.json({ servers })).catch((e) => fail(res, e));
  });
  r.post("/api/connectors/:id/connect", (req, res) => {
    void (async () => res.json(await startConnector(caller(req), idOf(req), getCloudAppPublicBaseUrl(req))))().catch((e) => fail(res, e));
  });
  r.get("/api/connectors/sessions/:sid", (req, res) => {
    const sid = s(req.params.sid);
    if (!/^[a-f0-9]{8,64}$/i.test(sid)) { res.status(404).json({ error: "Sign-in not found" }); return; }
    void (async () => {
      const o = await json(await memoryCloud(caller(req))(`/v1/cloud/oauth/sessions/${sid}`));
      res.json({ status: s(o.status), ...(s(o.error) ? { error: s(o.error) } : {}) });
    })().catch((e) => fail(res, e));
  });
  r.post("/api/connectors/:id/disconnect", (req, res) => {
    void (async () => {
      const id = idOf(req);
      const name = mcpCredentialKeyName(id);
      await json(await memoryCloud(caller(req))("/v1/cloud/vault/delete", { method: "POST", body: { keys: [{ name }] } }));
      res.json({ ok: true });
    })().catch((e) => fail(res, e));
  });
}
