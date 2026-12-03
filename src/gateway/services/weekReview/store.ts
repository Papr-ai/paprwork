/**
 * Week in review storage and generation. One row per week in the per-user Focus DB (week_reviews),
 * so every past week stays browsable and a teammate never sees another person's week.
 *
 *   generateWeek(week)   facts → words (writer) → story (saved, playable) → a picture per card
 *   ensureLastWeek()     starts last week's story in the background (first visit: 3 weeks)
 *   progress()           what's being made right now: the loading screen shows real stages
 *   listWeeks / getWeek  the history strip and the player
 *
 * Pictures come from the user's Google key (art.ts). Art is the slow part, so the story is saved
 * as soon as the words exist and each card's picture lands as it's painted.
 */
import { promises as fs } from "fs";
import path from "path";
import { artDir, paintScenes, parseArt, safeName, type ArtFn } from "./art.js";
import { readWeekFacts } from "./facts.js";
import { buildStory, isEmptyWeek } from "./story.js";
import type { WeekStory, WeekSummary } from "./types.js";
import { isWeekKey, lastFullWeek, rangeLabel, recentWeeks } from "./weeks.js";
import { writeCopy, type CallFn } from "./writer.js";

export { artDir };

/** Stages a week goes through; the loading screen walks the user through them. */
export type Stage = "reading" | "writing" | "painting" | "done";
export interface Progress { week: string; range: string; stage: Stage; painted: number; total: number }
const live = new Map<string, Progress>();
const inFlight = new Map<string, Promise<WeekStory>>();

export const progress = (): Progress[] => [...live.values()].sort((a, b) => b.week.localeCompare(a.week));
const set = (week: string, p: Partial<Progress>) => {
  const cur = live.get(week) ?? { week, range: rangeLabel(week), stage: "reading" as Stage, painted: 0, total: 0 };
  live.set(week, { ...cur, ...p });
};

async function db() {
  const m = await import("../focusDb.js");
  await m.ensureFocusDb();
  return m;
}

const SAVE = `INSERT INTO week_reviews (week, story_json, facts_json, writer, art, created_at, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
  ON CONFLICT(week) DO UPDATE SET story_json = excluded.story_json, facts_json = excluded.facts_json, writer = excluded.writer, art = excluded.art, updated_at = datetime('now')`;

export interface GenerateOptions { art?: boolean; call?: CallFn; force?: boolean; paint?: ArtFn }

export function generateWeek(week: string, opts: GenerateOptions = {}): Promise<WeekStory> {
  if (!isWeekKey(week)) return Promise.reject(Object.assign(new Error("week must be a Monday (YYYY-MM-DD)"), { status: 400 }));
  const running = inFlight.get(week);
  if (running) return running;
  const job = (async () => {
    set(week, { stage: "reading" });
    const facts = await readWeekFacts(week);
    set(week, { stage: "writing" });
    const { copy, writer } = isEmptyWeek(facts) ? { copy: {}, writer: "facts" } : await writeCopy(facts, opts.call);
    const story = buildStory(facts, copy, writer);
    const { focusQuery, focusWrite } = await db();
    const prevRaw = (await focusQuery("SELECT story_json, art FROM week_reviews WHERE week = ?", [week]))[0];
    // Keep pictures for cards that are still the same kind of scene; a forced rewrite repaints.
    const prevKinds = prevRaw ? (JSON.parse(String(prevRaw.story_json)) as WeekStory).moments.map((m) => m.kind) : [];
    const prevArt = parseArt(prevRaw?.art);
    let art: (string | null)[] = opts.force ? [] : story.moments.map((m, i) => (prevKinds[i] === m.kind ? prevArt[i] ?? null : null));
    const save = () => focusWrite(SAVE, [week, JSON.stringify({ ...story, art: undefined }), JSON.stringify(facts), writer, JSON.stringify(art)]);
    await save();
    if (opts.art !== false && !isEmptyWeek(facts)) {
      set(week, { stage: "painting" });
      art = await paintScenes(week, story.moments, facts, art, (painted, total) => {
        set(week, { painted, total });
      }, opts.paint);
      await save();
    }
    story.arts = art;
    story.art = art[0] ?? null;
    return story;
  })().finally(() => { inFlight.delete(week); live.delete(week); });
  inFlight.set(week, job);
  return job;
}

export async function getWeek(week: string): Promise<WeekStory | null> {
  if (!isWeekKey(week)) return null;
  const { focusQuery } = await db();
  const row = (await focusQuery("SELECT story_json, art FROM week_reviews WHERE week = ?", [week]))[0];
  if (!row) return null;
  const arts = parseArt(row.art);
  return { ...(JSON.parse(String(row.story_json)) as WeekStory), arts, art: arts[0] ?? null };
}

export async function listWeeks(): Promise<WeekSummary[]> {
  const { focusQuery } = await db();
  const rows = await focusQuery("SELECT week, story_json, art, seen_at FROM week_reviews ORDER BY week DESC LIMIT 52");
  return rows.map((r) => {
    const s = JSON.parse(String(r.story_json)) as WeekStory;
    const hours = Number(s.moments.find((m) => m.kind === "stat" && m.unit?.startsWith("h with"))?.value ?? 0);
    return { week: String(r.week), range: s.range ?? rangeLabel(String(r.week)), headline: s.moments[0]?.title ?? "", hours, seen: !!r.seen_at, art: parseArt(r.art).some(Boolean) };
  });
}

export async function markSeen(week: string): Promise<void> {
  if (!isWeekKey(week)) return;
  const { focusWrite } = await db();
  await focusWrite("UPDATE week_reviews SET seen_at = COALESCE(seen_at, datetime('now')) WHERE week = ?", [week]);
}

/**
 * Starts last week's story if it isn't there yet, without waiting (the screen shows progress).
 * The very first time (no history) the BACKFILL weeks before it are made too.
 * Returns the weeks it started.
 */
export const BACKFILL = 3;
export async function ensureLastWeek(now = Date.now()): Promise<string[]> {
  const week = lastFullWeek(now);
  if (inFlight.size) return [...inFlight.keys()];
  if (await getWeek(week)) return (await paintMissing(week)) ? [week] : [];
  const first = (await listWeeks()).length === 0;
  const weeks = first ? recentWeeks(now, BACKFILL) : [week];
  for (const w of weeks) set(w, { stage: "reading" });
  // Newest first, so the week the user opens is ready soonest.
  void (async () => {
    for (const w of weeks) await generateWeek(w).catch((e) => console.warn(`[week-review] ${w}:`, (e as Error).message));
  })();
  return weeks;
}

/**
 * Weeks made before every card had a picture (or made without a Google key) get their missing
 * scenes painted in the background, words untouched. The player shows progress while it runs.
 */
export async function paintMissing(week: string, make?: ArtFn): Promise<boolean> {
  if (!isWeekKey(week) || inFlight.has(week)) return false;
  const { focusQuery, focusWrite } = await db();
  const row = (await focusQuery("SELECT story_json, facts_json, writer, art FROM week_reviews WHERE week = ?", [week]))[0];
  if (!row) return false;
  const story = JSON.parse(String(row.story_json)) as WeekStory;
  const facts = JSON.parse(String(row.facts_json));
  const have = parseArt(row.art);
  if (isEmptyWeek(facts) || story.moments.every((_, i) => safeName(have[i]))) return false;
  set(week, { stage: "painting" });
  const job = (async () => {
    const art = await paintScenes(week, story.moments, facts, have, (painted, total) => set(week, { painted, total }), make);
    await focusWrite("UPDATE week_reviews SET art = ?, updated_at = datetime('now') WHERE week = ?", [JSON.stringify(art), week]);
    return { ...story, arts: art, art: art[0] ?? null };
  })().finally(() => { inFlight.delete(week); live.delete(week); });
  inFlight.set(week, job);
  void job.catch((e) => console.warn(`[week-review] paint ${week}:`, (e as Error).message));
  return true;
}

/** One card's picture (index into the week's art list). */
export async function artFile(week: string, index = 0): Promise<string | null> {
  if (!isWeekKey(week) || !Number.isInteger(index) || index < 0 || index > 20) return null;
  const { focusQuery } = await db();
  const name = parseArt((await focusQuery("SELECT art FROM week_reviews WHERE week = ?", [week]))[0]?.art)[index];
  if (!safeName(name)) return null;
  const file = path.join(artDir(), name);
  try { await fs.access(file); return file; } catch { return null; }
}
