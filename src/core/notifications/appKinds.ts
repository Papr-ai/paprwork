/**
 * Notification kinds an app declares in metadata.json (Android-style channels):
 *
 *   "notifications": { "kinds": [
 *     { "id": "deal.won", "label": "A deal you own closed", "level": "fyi" },
 *     { "id": "task.assigned", "label": "Someone assigned you a task", "level": "priority" }
 *   ] }
 *
 * papr.notify({ kind }) must name one of them. Settings lists them before anything is sent, so a
 * user can turn off exactly the noisy kind. An app tops out at Priority; Urgent is Papr's alone.
 */
export type AppNoticeLevel = "fyi" | "priority";
export interface AppNoticeKind { id: string; label: string; level: AppNoticeLevel }

const KIND_ID = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)*$/;
/** Kinds Papr Work uses itself; an app can't borrow their rows or chips. */
const RESERVED = /^(app|chat|key|job|proposal|connection|mention|billing|member|net|conn)(\.|$)/;

export function isValidKindId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 64 && KIND_ID.test(id) && !RESERVED.test(id);
}

/** Declared kinds from a parsed metadata.json. Bad entries are dropped (validate_app reports them). */
export function parseAppKinds(meta: unknown): AppNoticeKind[] {
  const raw = (meta as { notifications?: { kinds?: unknown } } | null)?.notifications?.kinds;
  if (!Array.isArray(raw)) return [];
  const out: AppNoticeKind[] = [];
  for (const k of raw) {
    const r = (k ?? {}) as Record<string, unknown>;
    if (!isValidKindId(r.id) || out.some((o) => o.id === r.id)) continue;
    const label = typeof r.label === "string" && r.label.trim() ? r.label.trim().slice(0, 120) : r.id;
    out.push({ id: r.id, label, level: r.level === "priority" ? "priority" : "fyi" });
  }
  return out;
}

export interface AppNotifyRequest { kind?: unknown; level?: unknown }
export type AppNotifyCheck = { ok: true; kind: AppNoticeKind; level: AppNoticeLevel } | { ok: false; error: string };

/** Is this papr.notify call allowed? Level is the declared one; a call may lower it to FYI, never raise it. */
export function checkAppNotify(kinds: AppNoticeKind[], req: AppNotifyRequest): AppNotifyCheck {
  if (typeof req.kind !== "string" || !req.kind) return { ok: false, error: "papr.notify needs a kind declared in metadata.json (notifications.kinds)" };
  const kind = kinds.find((k) => k.id === req.kind);
  if (!kind) {
    const have = kinds.map((k) => k.id).join(", ") || "none";
    return { ok: false, error: `Notification kind "${req.kind}" is not declared in metadata.json notifications.kinds (declared: ${have})` };
  }
  return { ok: true, kind, level: req.level === "fyi" ? "fyi" : kind.level };
}
