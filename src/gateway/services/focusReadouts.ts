/**
 * Focus readouts: did the work move the goal?
 *
 * Mark done ends the item, but not the question. When a brief priority tied to a goal (G3) is checked
 * off, we snapshot that goal's headline tracker number (the same "hero" the goal page shows). READOUT_DAYS
 * later the brief opens with one line: before → after, and whether it worked. Without this Focus can't
 * tell improving from merely changing.
 *
 * Storage: workspace/goals/readouts.json, next to metrics/<goal>.json (same owner, same lifetime).
 * A readout is shown from its due date for SHOW_DAYS days, then closed with its result kept as history.
 * Goals with no tracker numbers get no readout: we never guess an outcome.
 */
import { promises as fs } from "fs";
import path from "path";
import { getPaprWorkspaceDir } from "../../core/utils/paprRoot.js";
import { findTemplate, readMetrics, type MetricsFile } from "./focusTrackers.js";

export const READOUT_DAYS = 14;
const SHOW_DAYS = 3;
/** Within ±5% of the baseline counts as "no change". */
const FLAT = 0.05;

export interface Readout {
  key: string;
  goalId: string;
  title: string;
  metric: string;
  label: string;
  before: number;
  doneOn: string;
  dueOn: string;
  after?: number | null;
  verdict?: Verdict;
  closedOn?: string;
}
export type Verdict = "up" | "down" | "flat" | "no_data";

interface ReadoutsFile { version: 1; readouts: Record<string, Readout> }

const file = () => path.join(getPaprWorkspaceDir(), "goals", "readouts.json");

async function load(): Promise<ReadoutsFile> {
  try {
    const f = JSON.parse(await fs.readFile(file(), "utf8")) as ReadoutsFile;
    return f?.version === 1 && f.readouts ? f : { version: 1, readouts: {} };
  } catch {
    return { version: 1, readouts: {} };
  }
}

async function save(f: ReadoutsFile): Promise<void> {
  await fs.mkdir(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(f, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file());
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (date: string, n: number) => { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return day(d); };

/** First goal id in the item's text: "(G2)" in the title, else the "(G7 → G3 → G1)" chain in why (leaf first). */
export function goalIdOf(...texts: Array<string | undefined | null>): string | null {
  for (const t of texts) {
    const m = t?.match(/\bG\d+\b/);
    if (m) return m[0];
  }
  return null;
}

/** The goal's headline number: the template's hero, else its first metric, else the first number reported. */
export function heroOf(m: MetricsFile | null): { metric: string; label: string; value: number } | null {
  if (!m?.summary) return null;
  const t = findTemplate(m.template);
  const keys = [t?.hero, t?.metrics[0]?.key, ...Object.keys(m.summary)].filter((k): k is string => !!k);
  const metric = keys.find((k) => typeof m.summary[k] === "number");
  if (!metric) return null;
  const label = m.display?.label ?? t?.metrics.find((x) => x.key === metric)?.label ?? metric;
  return { metric, label, value: m.summary[metric] as number };
}

export function verdictOf(before: number, after: number | null | undefined): Verdict {
  if (after == null || !Number.isFinite(after)) return "no_data";
  if (before === 0) return after > 0 ? "up" : after < 0 ? "down" : "flat";
  const change = (after - before) / Math.abs(before);
  return change > FLAT ? "up" : change < -FLAT ? "down" : "flat";
}

/** Checked off: remember where the goal's number stood. No tracker numbers → no readout. */
export async function startReadout(input: { key: string; goalId: string; title: string; now?: Date }): Promise<Readout | null> {
  const hero = heroOf(await readMetrics(input.goalId));
  if (!hero) return null;
  const f = await load();
  const doneOn = day(input.now ?? new Date());
  const r: Readout = { key: input.key, goalId: input.goalId, title: input.title.slice(0, 200), metric: hero.metric, label: hero.label, before: hero.value, doneOn, dueOn: addDays(doneOn, READOUT_DAYS) };
  f.readouts[input.key] = r;
  await save(f);
  return r;
}

/** Undo: the item isn't done, so there is nothing to read out. */
export async function cancelReadout(key: string): Promise<void> {
  const f = await load();
  if (!f.readouts[key]) return;
  delete f.readouts[key];
  await save(f);
}

/** Readouts due today (shown for SHOW_DAYS days), with the current number. Older ones close with their result. */
export async function dueReadouts(now = new Date()): Promise<Readout[]> {
  const f = await load();
  const today = day(now);
  const due: Readout[] = [];
  let dirty = false;
  for (const r of Object.values(f.readouts)) {
    if (r.closedOn || r.dueOn > today) continue;
    const cur = (await readMetrics(r.goalId))?.summary?.[r.metric];
    const after = typeof cur === "number" ? cur : null;
    const out = { ...r, after, verdict: verdictOf(r.before, after) };
    if (addDays(r.dueOn, SHOW_DAYS) <= today) {
      f.readouts[r.key] = { ...out, closedOn: today };
      dirty = true;
    } else due.push(out);
  }
  if (dirty) await save(f);
  return due.sort((a, b) => a.dueOn.localeCompare(b.dueOn));
}

/** Closed readouts for one goal, newest first: what you did and what it changed. */
export async function goalReadouts(goalId: string): Promise<Readout[]> {
  return Object.values((await load()).readouts)
    .filter((r) => r.goalId === goalId)
    .sort((a, b) => b.doneOn.localeCompare(a.doneOn));
}
