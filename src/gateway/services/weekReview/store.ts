/**
 * Week in review storage and generation. One row per week in the per-user Focus DB (week_reviews),
 * so every past week stays browsable and a teammate never sees another person's week.
 *
 *   generateWeek(week)   facts → words (writer) → story → optional cover art → saved row
 *   ensureLastWeek()     Monday catch-up: makes last week's story once, if it isn't there yet
 *   listWeeks / getWeek  the history strip and the player
 *
 * The cover backdrop is optional and uses the user's Google API key (Gemini image) when one is set.
 * The prompt is abstract (shape, light, the goal's theme), never names or private data.
 */
import { promises as fs } from "fs";
import path from "path";
import { getPaprDataDir } from "../../../core/utils/paprRoot.js";
import { readWeekFacts } from "./facts.js";
import { buildStory, isEmptyWeek, peakGoal } from "./story.js";
import type { WeekFacts, WeekStory, WeekSummary } from "./types.js";
import { isWeekKey, lastFullWeek, rangeLabel, recentWeeks } from "./weeks.js";
import { writeCopy, type CallFn } from "./writer.js";

const ART_MODEL = "gemini-3.1-flash-image";
export const artDir = () => path.join(getPaprDataDir(), "week-review");
const inFlight = new Map<string, Promise<WeekStory>>();

async function db() {
  const m = await import("../focusDb.js");
  await m.ensureFocusDb();
  return m;
}

/** Abstract cover: mood from the week, never words, names or faces. */
export function artPrompt(f: WeekFacts): string {
  const peak = peakGoal(f);
  const theme = peak ? `progress on "${peak.title.slice(0, 80)}"` : "a calm, steady working week";
  return `Cinematic abstract photograph evoking ${theme}. Soft morning light, deep navy and electric blue tones, ` +
    `shallow depth of field, lots of negative space on the left for title text, premium editorial look. ` +
    `No text, no letters, no logos, no people, no faces.`;
}

async function makeArt(f: WeekFacts): Promise<string | null> {
  try {
    const { generateMedia } = await import("../mediaGeneration/MediaGenerationService.js");
    await fs.mkdir(artDir(), { recursive: true });
    const out = await generateMedia({ prompt: artPrompt(f), modelId: ART_MODEL, aspectRatio: "16:9", fileName: `week-${f.week}` }, { jobDir: artDir() });
    return path.basename(out.localPath);
  } catch (err) {
    console.warn("[week-review] no cover art:", (err as Error).message.slice(0, 160));
    return null;
  }
}

export interface GenerateOptions { art?: boolean; call?: CallFn; force?: boolean }

export function generateWeek(week: string, opts: GenerateOptions = {}): Promise<WeekStory> {
  if (!isWeekKey(week)) return Promise.reject(Object.assign(new Error("week must be a Monday (YYYY-MM-DD)"), { status: 400 }));
  const running = inFlight.get(week);
  if (running) return running;
  const job = (async () => {
    const facts = await readWeekFacts(week);
    const { copy, writer } = isEmptyWeek(facts) ? { copy: {}, writer: "facts" } : await writeCopy(facts, opts.call);
    const story = buildStory(facts, copy, writer);
    const { focusQuery, focusWrite } = await db();
    const prev = (await focusQuery("SELECT art FROM week_reviews WHERE week = ?", [week]))[0]?.art as string | null | undefined;
    const art = opts.art === false ? prev ?? null : (opts.force || !prev) && !isEmptyWeek(facts) ? (await makeArt(facts)) ?? prev ?? null : prev ?? null;
    story.art = art;
    await focusWrite(
      `INSERT INTO week_reviews (week, story_json, facts_json, writer, art, created_at, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(week) DO UPDATE SET story_json = excluded.story_json, facts_json = excluded.facts_json, writer = excluded.writer, art = excluded.art, updated_at = datetime('now')`,
      [week, JSON.stringify(story), JSON.stringify(facts), writer, art],
    );
    return story;
  })().finally(() => inFlight.delete(week));
  inFlight.set(week, job);
  return job;
}

export async function getWeek(week: string): Promise<WeekStory | null> {
  if (!isWeekKey(week)) return null;
  const { focusQuery } = await db();
  const row = (await focusQuery("SELECT story_json, art FROM week_reviews WHERE week = ?", [week]))[0];
  if (!row) return null;
  return { ...(JSON.parse(String(row.story_json)) as WeekStory), art: (row.art as string | null) ?? null };
}

export async function listWeeks(): Promise<WeekSummary[]> {
  const { focusQuery } = await db();
  const rows = await focusQuery("SELECT week, story_json, art, seen_at FROM week_reviews ORDER BY week DESC LIMIT 52");
  return rows.map((r) => {
    const s = JSON.parse(String(r.story_json)) as WeekStory;
    const hours = Number(s.moments.find((m) => m.kind === "stat" && m.unit?.startsWith("h with"))?.value ?? 0);
    return { week: String(r.week), range: s.range ?? rangeLabel(String(r.week)), headline: s.moments[0]?.title ?? "", hours, seen: !!r.seen_at, art: !!r.art };
  });
}

export async function markSeen(week: string): Promise<void> {
  if (!isWeekKey(week)) return;
  const { focusWrite } = await db();
  await focusWrite("UPDATE week_reviews SET seen_at = COALESCE(seen_at, datetime('now')) WHERE week = ?", [week]);
}

/**
 * Last week's story, made once on the first visit after it ends. The very first time (no history),
 * the BACKFILL weeks before it are made too, in parallel, so there are past weeks to look back on.
 * Cover art only for the newest week. Returns the weeks it made.
 */
export const BACKFILL = 3;
export async function ensureLastWeek(now = Date.now()): Promise<string[]> {
  const week = lastFullWeek(now);
  if (await getWeek(week)) return [];
  const first = (await listWeeks()).length === 0;
  const weeks = first ? recentWeeks(now, BACKFILL) : [week];
  await Promise.all(weeks.map((w) => generateWeek(w, { art: w === week }).catch((e) => console.warn(`[week-review] ${w}:`, (e as Error).message))));
  return weeks;
}

export async function artFile(week: string): Promise<string | null> {
  if (!isWeekKey(week)) return null;
  const { focusQuery } = await db();
  const name = (await focusQuery("SELECT art FROM week_reviews WHERE week = ?", [week]))[0]?.art;
  if (typeof name !== "string" || !name || name.includes("/") || name.includes("..")) return null;
  const file = path.join(artDir(), name);
  try { await fs.access(file); return file; } catch { return null; }
}
