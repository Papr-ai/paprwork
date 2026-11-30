/**
 * Send a notification from your app. Declare each kind once in metadata.json, then call:
 *
 *   "notifications": { "kinds": [
 *     { "id": "task.assigned", "label": "Someone assigned you a task", "level": "priority" },
 *     { "id": "deal.won", "label": "A deal you own closed" }
 *   ] }
 *
 *   import { papr } from '/__papr__/papr-sdk.ts';
 *   await papr.notify({ kind: 'task.assigned', key: task.id, title: `${who} assigned you ${task.name}` });
 *
 * - kind: must be declared, or the call throws with the declared list. Users can turn each kind off.
 * - key: same key again updates the notice in place and never pings twice (default: the title).
 * - level: the declared one; pass 'fyi' to send a quieter one. Apps never send Urgent.
 * - forYou: false keeps it inside the app (no dot, no desktop notification).
 * - to: teammate user ids (from papr.people()). They get it on their own list, on every device, under
 *   their own settings; you don't. Same org only, up to 20 people, rate-limited.
 * - needsAction: an action item instead of an FYI. It stays in their Focus (Needs you, blue dot) until
 *   your app clears it with papr.notify.resolve(key) or they press Done. due ranks it; actions are
 *   your buttons (up to 3), and presses come back through papr.onNotificationAction:
 *     await papr.notify({ kind: 'approval.needed', to: [id], key: req.id, title: 'Approve Acme discount',
 *       needsAction: true, due: '2026-12-05', actions: [{ label: 'Approve', id: 'approve' }] });
 *     papr.onNotificationAction(({ key, action }) => action === 'approve' && approve(key));
 *     await papr.notify.resolve(req.id);   // handled: gone for everyone it was sent to
 * Papr decides the rest (dot, desktop notification, Do Not Disturb, the user's settings).
 *
 * Published on apps.papr.ai, the same calls work for the signed-in visitor (signed out: { sent: false,
 * reason: "signed-out" }). Put <papr-notifications></papr-notifications> in your header for a bell
 * with their notices from this app and your buttons (importing papr-sdk registers it).
 */
export interface PaprNotifyOptions {
  kind: string;
  title: string;
  body?: string;
  key?: string;
  level?: "fyi" | "priority";
  forYou?: boolean;
  /** Teammate user ids (papr.people()). Omit to notify yourself. */
  to?: string[];
  /** An action item: stays until resolved (papr.notify.resolve) or they press Done. Always Priority. */
  needsAction?: boolean;
  /** YYYY-MM-DD, action items only. Focus ranks soonest first. */
  due?: string;
  /** Buttons on an action item (up to 3). Presses arrive via papr.onNotificationAction. */
  actions?: { label: string; id: string }[];
}
/** A button press (or "done") on one of your action items. key is the key you sent. */
export interface PaprNotificationAction { key: string; kind: string; action: string }
export interface PaprPerson { userId: string; name: string; email: string; me: boolean }
export interface PaprNotifyResult { sent: boolean; to?: string[]; kind?: string; level?: string; needsAction?: boolean; reason?: string }

type Invoke = (method: string, ...args: unknown[]) => Promise<unknown>;

/** Papr Work desktop answers through paprAPI.invoke. A published app (apps.papr.ai) has no paprAPI:
 *  it talks to its host's /api/notify routes, as the signed-in visitor. */
const invokeFn = () => (globalThis as unknown as { paprAPI?: { invoke?: Invoke } }).paprAPI?.invoke;
const onWeb = () => !invokeFn() && typeof fetch === "function" && typeof location !== "undefined" && /^https?:$/.test(location.protocol);
async function web<T>(path: string, body?: unknown): Promise<T | { error: string; status: number }> {
  const res = await fetch(`/api/notify/${path}`, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  return res.ok ? json : { error: json.error ?? `HTTP ${res.status}`, status: res.status };
}
const failed = (r: unknown): r is { error: string; status: number } => !!r && typeof (r as { error?: unknown }).error === "string" && typeof (r as { status?: unknown }).status === "number";

async function send(opts: PaprNotifyOptions): Promise<PaprNotifyResult> {
  if (!opts || typeof opts.kind !== "string" || typeof opts.title !== "string" || !opts.title.trim()) {
    throw new Error("papr.notify needs { kind, title }");
  }
  const invoke = invokeFn();
  if (!invoke) {
    if (!onWeb()) return { sent: false, reason: "not-in-papr-work" };
    const r = await web<PaprNotifyResult>("send", opts);
    if (!failed(r)) { notifyChanged(); return r; }
    // Signed out on the web: a notification needs someone to address. Undeclared kind etc.: throw like the desktop.
    if (r.status === 401) return { sent: false, reason: "signed-out" };
    throw new Error(r.error);
  }
  const r = (await invoke("papr.notify", opts)) as PaprNotifyResult | undefined;
  return r ?? { sent: false };
}

/** Teammates your app can notify (everyone in your organization, you marked `me`). */
export async function people(): Promise<PaprPerson[]> {
  const invoke = invokeFn();
  if (!invoke) {
    const r = onWeb() ? await web<{ people?: PaprPerson[] }>("people") : null;
    return r && !failed(r) ? r.people ?? [] : [];
  }
  const r = (await invoke("papr.people")) as { people?: PaprPerson[] } | undefined;
  return r?.people ?? [];
}

/** Your app handled an action item: it leaves Focus here and for every teammate it was sent to. */
async function resolve(key: string): Promise<{ resolved: boolean; teammates?: number }> {
  const invoke = invokeFn();
  if (!invoke) {
    const r = onWeb() ? await web<{ resolved: boolean; teammates?: number }>("resolve", { key }) : null;
    if (r && !failed(r)) notifyChanged();
    return r && !failed(r) ? r : { resolved: false };
  }
  return ((await invoke("papr.notify.resolve", key)) as { resolved: boolean; teammates?: number }) ?? { resolved: false };
}

export const notify = Object.assign(send, { resolve });

/** The <papr-notifications> bell listens for this to refresh after the app sends or resolves. */
export const NOTICES_CHANGED = "papr-notices-changed";
const notifyChanged = () => { try { globalThis.dispatchEvent?.(new Event(NOTICES_CHANGED)); } catch { /* no DOM */ } };

/** The bell (published app) hands a press to the app's handlers as a window event: each /__papr__ file
 *  is its own bundle, so module state isn't shared between the bell and the app's papr-sdk. */
export const NOTICE_ACTION_EVENT = "papr-notice-action-local";
export function deliverLocalAction(a: PaprNotificationAction): void {
  try { globalThis.dispatchEvent?.(new CustomEvent(NOTICE_ACTION_EVENT, { detail: a })); } catch { /* no DOM */ }
}

/** Someone pressed a button (or Done) on one of your action items: in Focus (Papr opened your app
 *  first) or on the <papr-notifications> bell in your published app. */
export function onNotificationAction(fn: (a: PaprNotificationAction) => void | Promise<void>): () => void {
  const seen = new Set<string>();
  const win = globalThis as unknown as { parent?: unknown; addEventListener?: (t: string, f: (e: MessageEvent) => void) => void; removeEventListener?: (t: string, f: (e: MessageEvent) => void) => void };
  if (!win.addEventListener) return () => {};
  const onLocal = (e: Event) => {
    const a = (e as CustomEvent<PaprNotificationAction>).detail;
    if (a) void Promise.resolve(fn({ key: String(a.key), kind: String(a.kind), action: String(a.action) })).catch(() => {});
  };
  win.addEventListener(NOTICE_ACTION_EVENT, onLocal as (e: MessageEvent) => void);
  const h = (e: MessageEvent) => {
    const d = e.data as { type?: string; nonce?: string; key?: unknown; kind?: unknown; action?: unknown } | null;
    if (!d || d.type !== "papr-notice-action" || typeof d.nonce !== "string" || e.source !== win.parent || seen.has(d.nonce)) return;
    seen.add(d.nonce);
    void Promise.resolve(fn({ key: String(d.key ?? ""), kind: String(d.kind ?? ""), action: String(d.action ?? "") })).catch(() => {});
  };
  win.addEventListener("message", h);
  // Published app: presses made in Papr Work's Focus while this app wasn't open wait on the server.
  // Claim them now and whenever the tab comes back (each is handed over once, across tabs).
  let claiming = false;
  const claim = async () => {
    if (claiming || !onWeb()) return;
    claiming = true;
    try {
      const r = await web<{ actions?: PaprNotificationAction[] }>("actions/claim", {});
      for (const a of failed(r) ? [] : r.actions ?? []) await Promise.resolve(fn({ key: String(a.key), kind: String(a.kind), action: String(a.action) })).catch(() => {});
    } catch { /* offline: next time */ } finally { claiming = false; }
  };
  const onVisible = () => { if ((globalThis as { document?: { visibilityState?: string } }).document?.visibilityState !== "hidden") void claim(); };
  const doc = (globalThis as { document?: { addEventListener?: (t: string, f: () => void) => void; removeEventListener?: (t: string, f: () => void) => void } }).document;
  void claim();
  doc?.addEventListener?.("visibilitychange", onVisible);
  return () => {
    win.removeEventListener?.("message", h); win.removeEventListener?.(NOTICE_ACTION_EVENT, onLocal as (e: MessageEvent) => void);
    doc?.removeEventListener?.("visibilitychange", onVisible);
  };
}
