/**
 * One order for everything Focus lists (Need you, To do, Waiting on). Tiers by rule, so the order is
 * predictable: live incident > late > due today / Jev "now" > Jev "today" > due later > Jev "this week" > rest.
 * Inside a tier: work for a priority goal first, then decisions, then the earliest date, then input order.
 */
import { dueRank } from "./dueTag";

export interface RankIn { due?: string | null; live?: boolean; priority?: boolean; decide?: boolean; when?: string | null }

export function rankTier(x: RankIn, now = new Date()): number {
  if (x.live) return 0;
  const d = dueRank(x.due, now);
  if (d < 0) return 1;
  if (d === 0 || x.when === "now") return 2;
  if (x.when === "today") return 3;
  if (d < 999) return 4;
  if (x.when === "this_week") return 5;
  return 6;
}

export function byRank<T>(items: T[], f: (t: T) => RankIn, now = new Date()): T[] {
  const key = (t: T) => { const x = f(t); return [rankTier(x, now), x.priority ? 0 : 1, x.decide ? 0 : 1, dueRank(x.due, now)]; };
  return items.map((t, i) => ({ t, i, k: key(t) }))
    .sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.k[2] - b.k[2] || a.k[3] - b.k[3] || a.i - b.i)
    .map((x) => x.t);
}
