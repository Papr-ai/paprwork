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
 * - action: with `to`, makes it an action item instead of an FYI. It reaches them as an ask in Focus
 *   (Needs you: I'm on it / Can't / Later) and sits in your Waiting on until they answer.
 *     await papr.notify({ kind: 'task.assigned', to: [id], title: 'Review the Q4 plan', action: { due: '2026-12-05' } });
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
  /** With `to`: an action item they answer (Focus ask), not an FYI. title defaults to the notification title. */
  action?: { title?: string; due?: string };
}
export interface PaprPerson { userId: string; name: string; email: string; me: boolean }
export interface PaprNotifyResult { sent: boolean; to?: string[]; kind?: string; level?: string; ask?: boolean; reason?: string }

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

/** Teammates your app can notify (everyone in your organization, you marked `me`). */
export async function people(): Promise<PaprPerson[]> {
  const invoke = (globalThis as unknown as { paprAPI?: { invoke?: Invoke } }).paprAPI?.invoke;
  if (!invoke) return [];
  const r = (await invoke("papr.people")) as { people?: PaprPerson[] } | undefined;
  return r?.people ?? [];
}
