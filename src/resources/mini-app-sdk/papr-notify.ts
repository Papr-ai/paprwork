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

async function send(opts: PaprNotifyOptions): Promise<PaprNotifyResult> {
  if (!opts || typeof opts.kind !== "string" || typeof opts.title !== "string" || !opts.title.trim()) {
    throw new Error("papr.notify needs { kind, title }");
  }
  const invoke = (globalThis as unknown as { paprAPI?: { invoke?: Invoke } }).paprAPI?.invoke;
  // Not in Papr Work (e.g. the published web app): nothing to deliver to yet.
  if (!invoke) return { sent: false, reason: "not-in-papr-work" };
  const r = (await invoke("papr.notify", opts)) as PaprNotifyResult | undefined;
  return r ?? { sent: false };
}

/** Teammates your app can notify (everyone in your organization, you marked `me`). */
export async function people(): Promise<PaprPerson[]> {
  const invoke = (globalThis as unknown as { paprAPI?: { invoke?: Invoke } }).paprAPI?.invoke;
  if (!invoke) return [];
  const r = (await invoke("papr.people")) as { people?: PaprPerson[] } | undefined;
  return r?.people ?? [];
}

/** Your app handled an action item: it leaves Focus here and for every teammate it was sent to. */
async function resolve(key: string): Promise<{ resolved: boolean; teammates?: number }> {
  const invoke = (globalThis as unknown as { paprAPI?: { invoke?: Invoke } }).paprAPI?.invoke;
  if (!invoke) return { resolved: false };
  return ((await invoke("papr.notify.resolve", key)) as { resolved: boolean; teammates?: number }) ?? { resolved: false };
}

export const notify = Object.assign(send, { resolve });

/** Someone pressed a button (or Done) on one of your action items in Focus. Papr opened your app first. */
export function onNotificationAction(fn: (a: PaprNotificationAction) => void | Promise<void>): () => void {
  const seen = new Set<string>();
  const win = globalThis as unknown as { parent?: unknown; addEventListener?: (t: string, f: (e: MessageEvent) => void) => void; removeEventListener?: (t: string, f: (e: MessageEvent) => void) => void };
  if (!win.addEventListener) return () => {};
  const h = (e: MessageEvent) => {
    const d = e.data as { type?: string; nonce?: string; key?: unknown; kind?: unknown; action?: unknown } | null;
    if (!d || d.type !== "papr-notice-action" || typeof d.nonce !== "string" || e.source !== win.parent || seen.has(d.nonce)) return;
    seen.add(d.nonce);
    void Promise.resolve(fn({ key: String(d.key ?? ""), kind: String(d.kind ?? ""), action: String(d.action ?? "") })).catch(() => {});
  };
  win.addEventListener("message", h);
  return () => win.removeEventListener?.("message", h);
}
