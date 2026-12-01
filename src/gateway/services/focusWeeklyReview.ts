/**
 * The weekly review: a set time (weekly by default) when Pen brings the numbers and you decide.
 *
 * Pen prepares it from what Focus already knows. Nothing here is generated or guessed:
 * - moved:   your three, with this week's chat hours and how many brief items you checked off.
 * - results: "Did it work?" readouts that closed since the last review (tracker numbers only).
 * - unmeasured: goals in your three with no tracker numbers. Pen says so and asks you instead
 *            ("Did it move?" yes / no / not sure). Your answer is saved as yours, never as a number.
 * - stuck:   goals with no activity in 30 days. You choose: close, keep, or talk it through.
 * - new:     a goal outside your three that took real time this week. Make it one of three, or let it go.
 *
 * When none of that has anything in it, the review says so and offers to skip.
 * Storage: workspace/goals/review.json (settings + one line per finished review).
 */
import { promises as fs } from "fs";
import path from "path";
import { getPaprWorkspaceDir } from "../../core/utils/paprRoot.js";
import type { FocusGoal, FocusState } from "./focusGoals.js";
import type { Readout } from "./focusReadouts.js";

export type Cadence = "weekly" | "biweekly" | "monthly" | "off";
export type SelfReport = "yes" | "no" | "unsure";
const CADENCE_DAYS: Record<Exclude<Cadence, "off">, number> = { weekly: 7, biweekly: 14, monthly: 28 };
const NEW_GOAL_HOURS = 3;
const DAY = 86_400_000;

export interface ReviewDone { on: string; kept: string[]; closed?: string[]; selfReports?: Record<string, SelfReport>; skipped?: boolean }
export interface ReviewFile {
  version: 1;
  cadence: Cadence;
  /** 0 = Sunday … 6 = Saturday. Default Monday. */
  day: number;
  /** The calendar invite is offered once; Pen only adds it if you say yes. */
  calendar?: "offered" | "added" | "declined";
  history: ReviewDone[];
}

export interface PreparedReview {
  cadence: Cadence;
  day: number;
  calendar?: ReviewFile["calendar"];
  due: boolean;
  lastOn: string | null;
  nextOn: string | null;
  /** Nothing moved, stuck or new: offer to skip. */
  quiet: boolean;
  moved: { goalId: string; title: string; hours7: number; done: number }[];
  results: Readout[];
  unmeasured: { goalId: string; title: string; hours7: number; done: number }[];
  stuck: { goalId: string; title: string; why: string }[];
  fresh: { goalId: string; title: string; hours7: number }[];
}

const file = () => path.join(getPaprWorkspaceDir(), "goals", "review.json");
/** Your local calendar date (YYYY-MM-DD). Review days are local: a Friday review is due on your Friday. */
const day = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
/** Calendar arithmetic on a YYYY-MM-DD string (time zone free). */
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

export async function readReview(): Promise<ReviewFile> {
  try {
    const f = JSON.parse(await fs.readFile(file(), "utf8")) as ReviewFile;
    if (f?.version === 1 && Array.isArray(f.history)) return { ...f, day: Number.isInteger(f.day) ? f.day : 1 };
  } catch { /* first run */ }
  return { version: 1, cadence: "weekly", day: 1, history: [] };
}

async function writeReview(f: ReviewFile): Promise<void> {
  await fs.mkdir(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify({ ...f, history: f.history.slice(-52) }, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file());
}

/** Due on the review day once the cadence has passed since the last review (or there never was one). */
export function schedule(f: ReviewFile, now: number): { due: boolean; lastOn: string | null; nextOn: string | null } {
  const lastOn = f.history.at(-1)?.on ?? null;
  if (f.cadence === "off") return { due: false, lastOn, nextOn: null };
  const every = CADENCE_DAYS[f.cadence];
  // The most recent review day, today included.
  const slot = addDays(day(now), -((new Date(now).getDay() - f.day + 7) % 7));
  const gap = lastOn ? (Date.parse(`${slot}T12:00:00Z`) - Date.parse(`${lastOn}T12:00:00Z`)) / DAY : Infinity;
  const due = gap >= every - 1;
  return { due, lastOn, nextOn: due ? slot : nextSlot(addDays(lastOn!, every - 1), f.day) };
}

/** The first review day on or after `ymd` (same rule as `due`, so the date shown is the day it comes up). */
function nextSlot(ymd: string, weekday: number): string {
  const wd = new Date(`${ymd}T12:00:00Z`).getUTCDay();
  return addDays(ymd, (weekday - wd + 7) % 7);
}

/** A goal is measured only when a tracker has reported a real number for it. */
const hasNumbers = (g: FocusGoal) => Object.values(g.tracker?.metrics?.summary ?? {}).some((v) => typeof v === "number");

/** Everything the review shows, from Focus state, readouts and your checked-off items. Pure, so it is testable. */
export function prepare(
  f: ReviewFile, state: Pick<FocusState, "three" | "candidates">, closed: Readout[], doneByGoal: Map<string, number>, now: number,
): PreparedReview {
  const s = schedule(f, now);
  const since = s.lastOn ?? addDays(day(now), -7);
  const row = (g: FocusGoal) => ({ goalId: g.id, title: g.title, hours7: Math.round((g.signals?.hours7 ?? 0) * 10) / 10, done: doneByGoal.get(g.id) ?? 0 });
  const moved = state.three.filter((g) => (g.signals?.hours7 ?? 0) >= 0.5 || (doneByGoal.get(g.id) ?? 0) > 0).map(row);
  const results = closed.filter((r) => r.verdict && r.verdict !== "no_data" && (r.closedOn ?? r.dueOn) >= since);
  const unmeasured = state.three.filter((g) => !hasNumbers(g)).map(row);
  const stuck = [...state.three, ...state.candidates]
    .filter((g) => g.signals?.stale && g.origin === "identity")
    .map((g) => ({ goalId: g.id, title: g.title, why: "No chat time, log mention or open task in 30 days" }));
  const fresh = state.candidates
    .filter((g) => (g.signals?.hours7 ?? 0) >= NEW_GOAL_HOURS && !g.signals?.stale)
    .sort((a, b) => (b.signals?.hours7 ?? 0) - (a.signals?.hours7 ?? 0))
    .slice(0, 2)
    .map((g) => ({ goalId: g.id, title: g.title, hours7: Math.round((g.signals?.hours7 ?? 0) * 10) / 10 }));
  const quiet = !moved.length && !results.length && !stuck.length && !fresh.length;
  return { cadence: f.cadence, day: f.day, calendar: f.calendar, ...s, quiet, moved, results, unmeasured, stuck, fresh };
}

export async function getReview(now = Date.now()): Promise<PreparedReview> {
  const [f, { getFocus }, readouts, { focusQuery }] = await Promise.all([
    readReview(), import("./focusGoals.js"), import("./focusReadouts.js"), import("./focusDb.js"),
  ]);
  const state = await getFocus(now);
  const since = f.history.at(-1)?.on ?? addDays(day(now), -7);
  const all = (await Promise.all(state.three.map((g) => readouts.goalReadouts(g.id)))).flat();
  // Items you checked off since the last review, per goal (the brief tags each with its goal).
  const rows = await focusQuery(
    "SELECT title FROM brief_reviews WHERE status = 'complete' AND updated_at >= ?", [since],
  ).catch(() => []);
  const doneByGoal = new Map<string, number>();
  for (const r of rows) {
    const id = readouts.goalIdOf(String(r.title ?? ""));
    if (id) doneByGoal.set(id, (doneByGoal.get(id) ?? 0) + 1);
  }
  return prepare(f, state, all, doneByGoal, now);
}

export async function setReviewSettings(input: { cadence?: string; day?: number; calendar?: string }): Promise<ReviewFile> {
  const f = await readReview();
  if (input.cadence && ["weekly", "biweekly", "monthly", "off"].includes(input.cadence)) f.cadence = input.cadence as Cadence;
  if (Number.isInteger(input.day) && input.day! >= 0 && input.day! <= 6) f.day = input.day!;
  if (input.calendar && ["offered", "added", "declined"].includes(input.calendar)) f.calendar = input.calendar as ReviewFile["calendar"];
  await writeReview(f);
  return f;
}

/** Finish (or skip) this review. Your "did it move?" answers are kept as yours, beside the numbers. */
export async function finishReview(input: Partial<ReviewDone>, now = Date.now()): Promise<ReviewFile> {
  const f = await readReview();
  const reports: Record<string, SelfReport> = {};
  for (const [k, v] of Object.entries(input.selfReports ?? {})) if (/^[\w-]+$/.test(k) && (v === "yes" || v === "no" || v === "unsure")) reports[k] = v;
  const ids = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === "string").slice(0, 10) : []);
  f.history.push({ on: day(now), kept: ids(input.kept), closed: ids(input.closed), selfReports: reports, skipped: !!input.skipped || undefined });
  await writeReview(f);
  return f;
}
