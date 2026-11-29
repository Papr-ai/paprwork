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
 * Papr decides the rest (dot, desktop notification, Do Not Disturb, the user's settings).
 */
export interface PaprNotifyOptions {
  kind: string;
  title: string;
  body?: string;
  key?: string;
  level?: "fyi" | "priority";
  forYou?: boolean;
}
export interface PaprNotifyResult { sent: boolean; kind?: string; level?: string; reason?: string }

type Invoke = (method: string, ...args: unknown[]) => Promise<unknown>;

export async function notify(opts: PaprNotifyOptions): Promise<PaprNotifyResult> {
  if (!opts || typeof opts.kind !== "string" || typeof opts.title !== "string" || !opts.title.trim()) {
    throw new Error("papr.notify needs { kind, title }");
  }
  const invoke = (globalThis as unknown as { paprAPI?: { invoke?: Invoke } }).paprAPI?.invoke;
  // Not in Papr Work (e.g. the published web app): nothing to deliver to yet.
  if (!invoke) return { sent: false, reason: "not-in-papr-work" };
  const r = (await invoke("papr.notify", opts)) as PaprNotifyResult | undefined;
  return r ?? { sent: false };
}
