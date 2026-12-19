/**
 * Needs you today: one count for Pen's badge, Today's "N need you" and the Tasks tab.
 * Asks come from the server (the truth on every device); everything else from local notices.
 *   - An ask counts once, by id: its local notice never adds a second.
 *   - A local ask notice whose ask the server no longer has open drops out (answered elsewhere).
 *   - Later takes an ask out of today; it still counts in Tasks → Need you (the total).
 *   - Before the server answers (asks = null), the local list stands in, so the badge never blanks.
 */
import type { Notice } from "../types/notices.js";

export interface OpenAsk { id: string; theirs: boolean }

/** The ask a notice is about: "mention:<id>" (asked of you) or "mention.due:<id>" (you said you'd do it by). */
export function askIdOf(n: Notice): string | null {
  if (n.kind === "mention" && n.key.startsWith("mention:")) return n.key.slice(8);
  if (n.kind === "mention.due" && n.key.startsWith("mention.due:")) return n.key.slice(12);
  return null;
}
const isAskNotice = (n: Notice) => askIdOf(n) !== null;

export function needsToday<A extends OpenAsk>(needs: Notice[], later: Notice[], asks: A[] | null) {
  if (!asks) {
    const laterN = later.length;
    return { needs, asks: [] as A[], laterAsks: [] as A[], count: needs.length, total: needs.length + laterN, local: true };
  }
  const mine = asks.filter((a) => !a.theirs);
  const open = new Set(mine.map((a) => a.id));
  const laterIds = new Set(later.map(askIdOf).filter((x): x is string => !!x));
  const today = mine.filter((a) => !laterIds.has(a.id));
  const laterAsks = mine.filter((a) => laterIds.has(a.id));
  // Ask notices stay only while their ask is open (the card's Later / Close act on them); the
  // "due" reminder is the same ask again, so it never counts on its own.
  const kept = needs.filter((n) => !isAskNotice(n) || (n.kind === "mention" && open.has(askIdOf(n)!)));
  const others = kept.filter((n) => !isAskNotice(n)).length;
  const count = today.length + others;
  const total = count + laterAsks.length + later.filter((n) => !isAskNotice(n)).length;
  return { needs: kept, asks: today, laterAsks, count, total, local: false };
}
