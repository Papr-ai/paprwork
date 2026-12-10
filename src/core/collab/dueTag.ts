/**
 * The due tag Focus shows on an item: only from a real date someone set (the asker's due, an app's due,
 * a promise they made). Never invented. Late leads, then today, tomorrow, the weekday, then the date.
 *   "3d late" · "Due today" · "Due tomorrow" · "Due Fri" · "Due Dec 18"
 */
export type DueTone = "late" | "today" | "soon" | "later";
export interface DueTag { text: string; tone: DueTone; days: number; title: string }

const DAY = 86_400_000;

export function dueTag(due: string | null | undefined, from?: string | null, now = new Date()): DueTag | null {
  if (!due) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(due.trim());
  if (!m) return null; // free text ("soon") isn't a date: no tag
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const days = Math.round((d.getTime() - new Date(now).setHours(0, 0, 0, 0)) / DAY);
  const date = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  const title = `${from ? `${from} · ` : ""}due ${date}`;
  if (days < 0) return { text: `${-days}d late`, tone: "late", days, title };
  if (days === 0) return { text: "Due today", tone: "today", days, title };
  if (days === 1) return { text: "Due tomorrow", tone: "soon", days, title };
  if (days < 7) return { text: `Due ${d.toLocaleDateString("en-US", { weekday: "short" })}`, tone: "soon", days, title };
  return { text: `Due ${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`, tone: "later", days, title };
}

/** Rank by date: late first, then soonest; undated last (Jev's when decides those). */
export const dueRank = (due: string | null | undefined, now = new Date()) => dueTag(due, null, now)?.days ?? 999;
