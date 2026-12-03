/** Weeks are Monday–Sunday in the user's local time, keyed by the Monday (YYYY-MM-DD). */
const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");

export const ymd = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Local midnight on the Monday of the week containing `ms`. */
export function mondayOf(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

/** Local midnight of a YYYY-MM-DD key. */
export function startOf(week: string): number {
  const [y, m, d] = week.split("-").map(Number);
  return new Date(y, m - 1, d).getTime();
}

export const isWeekKey = (s: unknown): s is string =>
  typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(startOf(s)).getDay() === 1;

/** [start, end) of the week in ms; end is next Monday's local midnight (DST safe). */
export function weekBounds(week: string): { start: number; end: number } {
  const start = startOf(week);
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  return { start, end: end.getTime() };
}

/** The last week that has fully ended. On Monday that is the week before. */
export const lastFullWeek = (now: number): string => ymd(mondayOf(mondayOf(now) - DAY));

/** The n weeks before `now`'s week, newest first. */
export function recentWeeks(now: number, n: number): string[] {
  const out: string[] = [];
  let m = mondayOf(now);
  for (let i = 0; i < n; i++) { m = mondayOf(m - DAY); out.push(ymd(m)); }
  return out;
}

/** "Nov 23–29" or "Nov 30 – Dec 6". */
export function rangeLabel(week: string): string {
  const s = new Date(startOf(week));
  const e = new Date(startOf(week));
  e.setDate(e.getDate() + 6);
  const mon = (d: Date) => d.toLocaleDateString("en-US", { month: "short" });
  return s.getMonth() === e.getMonth() ? `${mon(s)} ${s.getDate()}–${e.getDate()}` : `${mon(s)} ${s.getDate()} – ${mon(e)} ${e.getDate()}`;
}

export const DAY_LABELS = ["M", "T", "W", "T", "F", "S", "S"];
export const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
