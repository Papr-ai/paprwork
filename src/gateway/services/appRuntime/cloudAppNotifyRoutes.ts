/**
 * papr.notify on apps.papr.ai: the published app's notifications, for the signed-in visitor.
 * Same contract as the desktop (kinds declared in the published metadata.json, same notice keys),
 * stored on the memory server's notice list, so they also reach the visitor's Papr Work.
 *
 *   POST /api/notify/send     { kind, title, body?, key?, level?, to?, needsAction?, due?, actions? }
 *   GET  /api/notify/list     this app's notices for you (not done)
 *   POST /api/notify/mark     { keys, state: seen | done }   only this app's notices
 *   POST /api/notify/resolve  { key }                         the app handled an action item (everyone it reached)
 *   GET  /api/notify/people   teammates you can send to
 *
 * Signed out: 401 (a notification is addressed to someone). No access to the app: 403.
 */
import express, { type Express, type Request, type Response } from "express";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { runtimeFetch } from "./memoryRuntimeClient.js";
import { checkAppNotify, parseAppKinds } from "../../../core/notifications/appKinds.js";
import { appItemGroup, appNotice, type NotifyArgs } from "../../../core/notifications/appNotice.js";

type Row = Record<string, unknown>;
export class NotifyHttpError extends Error { constructor(public status: number, message: string) { super(message); } }

/** Who is asking and for which app; null when the visitor can't read the app. */
export interface NotifyCaller {
  token: string; userId?: string; appId: string; appName: string; metadata: string | null; namespaceId: string;
  /** The app's workspace key. With it the notice lands in the app's org (where the visitor's Papr Work
   *  for that workspace pulls it), acting as the visitor. Without it: the session's default org. */
  apiKey?: string;
}
export interface NotifyDeps {
  caller(req: Request): Promise<NotifyCaller | "signed-out" | null>;
  people(caller: NotifyCaller): Promise<{ userId: string; name: string; email: string }[]>;
  mem?: (c: NotifyCaller, path: string, method?: string, body?: unknown) => Promise<Row>;
}

async function memCall(c: NotifyCaller, viaKey: boolean, path: string, method: string, body?: unknown): Promise<globalThis.Response> {
  const sep = path.includes("?") ? "&" : "?";
  const url = `${getMemoryServerBaseUrl()}/v1/cloud/notices${path}${viaKey && c.userId ? `${sep}external_user_id=${encodeURIComponent(c.userId)}` : ""}`;
  const auth: Record<string, string> = viaKey ? { "X-API-Key": c.apiKey! } : { "X-Session-Token": c.token };
  return runtimeFetch(url, {
    method, headers: { ...auth, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, 15_000);
}

async function memFetch(c: NotifyCaller, path: string, method = "GET", body?: unknown): Promise<Row> {
  let res = await memCall(c, Boolean(c.apiKey && c.userId), path, method, body);
  // A visitor who isn't a member of the app's workspace can't act there: fall back to their own session.
  if (res.status === 403 && c.apiKey && c.userId) res = await memCall(c, false, path, method, body);
  const json = (await res.json().catch(() => ({}))) as Row;
  if (!res.ok) throw new NotifyHttpError(res.status, String(json.detail ?? `notices ${res.status}`));
  return json;
}

const mine = (appId: string) => (n: Row) => (n.source as Row | undefined)?.type === "app" && (n.source as Row).id === appId;

export function registerNotifyRoutes(app: Express, deps: NotifyDeps): void {
  const mem = deps.mem ?? memFetch;
  const r = express.Router();
  r.use(express.json({ limit: "64kb" }));
  const h = (fn: (req: Request, c: NotifyCaller) => Promise<unknown>) => (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "private, no-store");
    void (async () => {
      const c = await deps.caller(req);
      if (c === "signed-out") throw new NotifyHttpError(401, "Sign in with Papr to get notifications");
      if (!c) throw new NotifyHttpError(403, "You don't have access to this app");
      return fn(req, c);
    })().then((out) => res.json(out ?? { ok: true })).catch((e: Error) => {
      const status = e instanceof NotifyHttpError ? e.status : 500;
      if (status >= 500) console.warn("[CloudAppHost] notify:", e.message.slice(0, 200));
      res.status(status).json({ error: status === 404 ? "Notifications aren't on this server yet" : e.message });
    });
  };

  r.post("/send", h(async (req, c) => {
    const p = (req.body ?? {}) as Row;
    if (typeof p.title !== "string" || !p.title.trim()) throw new NotifyHttpError(400, "papr.notify needs { kind, title }");
    let meta: unknown = null;
    try { meta = c.metadata ? JSON.parse(c.metadata) : null; } catch { /* unreadable: no kinds */ }
    const check = checkAppNotify(parseAppKinds(meta), { kind: p.kind, level: p.level });
    if (!check.ok) throw new NotifyHttpError(400, check.error);
    const key = typeof p.key === "string" && p.key ? p.key.slice(0, 200) : p.title.slice(0, 200);
    const body = typeof p.body === "string" ? p.body.slice(0, 500) : undefined;
    const notice = appNotice(c.appId, c.appName, check, key, p as unknown as NotifyArgs, body);
    const out = { kind: check.kind.id, level: notice.level, needsAction: notice.type === "condition" };
    if (Array.isArray(p.to) && p.to.length) {
      const sent = ((await mem(c, "/send", "POST", { to: p.to, notice })).sent as string[]) ?? [];
      return { sent: sent.length > 0, to: sent, ...out };
    }
    // To yourself (the default). forYou: false means it stays inside the app: nothing to store.
    if (p.forYou === false) return { sent: false, ...out };
    await mem(c, "", "POST", { notice });
    return { sent: true, ...out };
  }));

  r.get("/list", h(async (_req, c) => {
    const rows = ((await mem(c, "?limit=500")).notices as Row[]) ?? [];
    return { notices: rows.filter(mine(c.appId)).filter((n) => n.state !== "done") };
  }));

  r.post("/mark", h(async (req, c) => {
    const b = (req.body ?? {}) as Row;
    const state = b.state === "seen" ? "seen" : b.state === "done" ? "done" : null;
    const keys = (Array.isArray(b.keys) ? b.keys : []).filter((k): k is string => typeof k === "string" && k.startsWith(`app:${c.appId}:`)).slice(0, 100);
    if (!state) throw new NotifyHttpError(400, "state must be seen or done");
    if (!keys.length) return { notices: [] };
    return mem(c, "/mark", "POST", { keys, state });
  }));

  r.post("/resolve", h(async (req, c) => {
    const key = (req.body as Row | undefined)?.key;
    if (typeof key !== "string" || !key) throw new NotifyHttpError(400, "papr.notify.resolve needs the key you sent");
    const n = Number((await mem(c, "/send/resolve", "POST", { group: appItemGroup(c.appId, key.slice(0, 200)) })).resolved ?? 0);
    return { resolved: n > 0, teammates: n };
  }));

  // Presses on this app's action items made in Papr Work while the app wasn't open (each handed over once).
  r.post("/actions/claim", h(async (_req, c) => {
    const rows = ((await mem(c, "/actions/claim", "POST", { appId: c.appId })).actions as Row[]) ?? [];
    const pre = (kind: unknown) => `app:${c.appId}:${String(kind)}:`;
    return { actions: rows.map((a) => {
      const key = String(a.key ?? "");
      return { key: key.startsWith(pre(a.kind)) ? key.slice(pre(a.kind).length) : key, kind: String(a.kind ?? ""), action: String(a.action ?? "") };
    }) };
  }));

  r.get("/people", h(async (_req, c) => ({
    people: (await deps.people(c)).map((m) => ({ ...m, me: m.userId === c.userId })),
  })));

  app.use("/api/notify", r);
}
