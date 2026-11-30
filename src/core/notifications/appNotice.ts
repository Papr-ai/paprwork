/**
 * The notice papr.notify raises, shared by the desktop gateway and apps.papr.ai (published apps),
 * so a kind, key and buttons mean the same thing wherever the app runs.
 */
import type { AppNoticeKind } from "./appKinds.js";
import type { NoticeInput } from "../types/notices.js";

/** What the app passed to papr.notify, after the kind check. */
export interface NotifyArgs { needsAction?: unknown; due?: unknown; actions?: unknown; title: string }

/** The group an action item resolves by: the same on every device and for every teammate. */
export const appItemGroup = (appKey: string, key: string) => `app:${appKey}:item:${key}`;

/**
 * One notice for papr.notify, to you or to teammates. FYI: an event (seeing it clears it).
 * Action item (needsAction): a priority condition that stays in Needs you until the app resolves it
 * or you mark it done. The app's buttons come back to it as papr.onNotificationAction.
 */
export function appNotice(appKey: string, name: string, check: { kind: AppNoticeKind; level: "fyi" | "priority" },
  key: string, p: NotifyArgs, body?: string): NoticeInput {
  const act = p.needsAction === true;
  const buttons = (Array.isArray(p.actions) ? p.actions : []).flatMap((a) => {
    const x = a as { label?: unknown; id?: unknown };
    return typeof x?.label === "string" && x.label.trim() && typeof x.id === "string" && /^[\w.-]{1,40}$/.test(x.id)
      ? [{ label: x.label.trim().slice(0, 40), intent: `app:${x.id}` }] : [];
  }).slice(0, 3);
  const due = typeof p.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.due) ? p.due : undefined;
  return {
    key: `app:${appKey}:${check.kind.id}:${key}`, kind: check.kind.id, type: act ? "condition" : "event",
    level: act ? "priority" : check.level, title: p.title.slice(0, 200), ...(body ? { body } : {}),
    source: { type: "app", id: appKey, name }, owner: { kind: "app", id: appKey, name },
    ...(act ? { resolveGroup: appItemGroup(appKey, key), ...(due ? { due } : {}) } : {}),
    actions: [...(act ? buttons : []), { label: "Open", intent: "open" }],
  };
}
