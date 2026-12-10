/**
 * More of the week, beyond chat hours and tasks. All read-only, all fail soft to "nothing":
 *
 *   agents  job and sub-agent runs in chats.db (job:<jobId>:<run>, delegation:*), named from the jobs index.
 *   work    where your own chat time went: apps (turn_app_id → app title) and repos (turn_repo).
 *   people  asks you finished for teammates, and asks they finished for you (collab mentions).
 *   logs    the daily logs Pen writes (workspace/memory/YYYY-MM-DD.md): what you worked on, decisions, quotes.
 *
 * The pure parts (parseLog, summarizeAgents, summarizeWork) are unit-tested without files.
 */
import { promises as fs } from "fs";
import path from "path";
import { getPaprWorkspaceDir } from "../../../core/utils/paprRoot.js";
import { resolvePaprUserDataPath } from "../../../core/utils/paprWorkspace.js";
import { plain } from "./facts.js";
import type { WeekExtras } from "./types.js";
import { weekBounds, ymd } from "./weeks.js";

const H = 3_600_000;
const round1 = (n: number) => Math.round(n * 10) / 10;
const clip = (t: string, n = 96) => (t.length <= n ? t : `${t.slice(0, Math.max(40, t.lastIndexOf(" ", n - 1))).trimEnd()}…`);
const first = (name: string) => (name || "").trim().split(/\s+/)[0] || "Someone";

/** One log bullet → a short line: the bold lead if there is one, else up to the source (" — src: …"). */
function cleanBullet(s: string): string {
  const bold = /^\*\*(.+?)\*\*/.exec(s);
  let t = bold ? bold[1] : s.split(/\s+[—–]\s+|\s+--\s+/)[0];
  t = plain(t.replace(/\*\*/g, "").replace(/\s*\((?:G[\w-]*(?:\s*,\s*G[\w-]*)*)\)/g, "")).replace(/[.\s]+$/, "");
  // Log filler ("None new today", "No user-driven work found") isn't a decision or a highlight.
  if (/^(none|no |nothing|n\/a)/i.test(t)) return "";
  return t.length >= 8 ? clip(t, 110) : "";
}

/** A daily log → what you worked on, what you decided, and short quotes from your chats. */
export function parseLog(md: string): NonNullable<WeekExtras["logs"]> {
  const out = { highlights: [] as string[], decisions: [] as string[], quotes: [] as string[] };
  let sec: "" | "work" | "dec" = "";
  for (const line of md.split("\n")) {
    const h = /^##\s+(.*)/.exec(line);
    if (h) { sec = /user work/i.test(h[1]) ? "work" : /decision|insight/i.test(h[1]) && !/pending/i.test(h[1]) ? "dec" : ""; continue; }
    if (!sec) continue;
    const q = /^\s*>\s*["“](.{20,160}?)["”]/.exec(line);
    if (q) { out.quotes.push(q[1].trim()); continue; }
    const b = /^- (.*)/.exec(line);
    const t = b ? cleanBullet(b[1]) : "";
    if (t) (sec === "work" ? out.highlights : out.decisions).push(t);
  }
  return out;
}

/** Papr's own upkeep jobs: they run for every user and aren't "your" agents, so the card leaves them out. */
const HOUSEKEEPING = /^(daily brief generator|wiki writer|papr sleep cycle|sleep cycle|memory writer)\b/i;
export const isHousekeeping = (name: string) => HOUSEKEEPING.test(name.trim());

export interface RunRow { id: string; ms: number }
/** Background runs: how many, how long, and which jobs ran most. */
export function summarizeAgents(rows: RunRow[], jobNames: Map<string, string>): WeekExtras["agents"] {
  const runs = new Set<string>(), per = new Map<string, Set<string>>();
  let ms = 0;
  for (const r of rows) {
    const [kind, id] = r.id.split(":");
    const name = kind === "delegation" ? "Sub-agent tasks" : jobNames.get(id ?? "");
    if (name && isHousekeeping(name)) continue;
    runs.add(r.id); ms += r.ms > 0 ? r.ms : 0;
    if (!name) continue;
    if (!per.has(name)) per.set(name, new Set());
    per.get(name)!.add(r.id);
  }
  if (!runs.size) return undefined;
  const top = [...per.entries()].map(([name, s]) => ({ name: clip(name, 48), runs: s.size })).sort((a, b) => b.runs - a.runs).slice(0, 4);
  return { runs: runs.size, hours: round1(ms / H), top };
}

export interface WorkRow { app: string | null; repo: string | null; ms: number }
/** Your chat time by app or repo (worktree suffixes folded into the repo). */
export function summarizeWork(rows: WorkRow[], appTitles: Map<string, string>): WeekExtras["work"] {
  const by = new Map<string, number>();
  for (const r of rows) {
    const name = (r.app && appTitles.get(r.app.toLowerCase())) || (r.repo ? r.repo.replace(/-wt(?:-.*)?$/, "") : "");
    if (!name || name.length < 2) continue;
    by.set(name, (by.get(name) ?? 0) + (r.ms > 0 ? r.ms : 0));
  }
  const out = [...by.entries()].map(([name, ms]) => ({ name: clip(name, 40), hours: round1(ms / H) })).filter((w) => w.hours >= 0.5)
    .sort((a, b) => b.hours - a.hours).slice(0, 5);
  return out.length ? out : undefined;
}

async function readChatsDb<T>(sql: string, week: string): Promise<T[]> {
  const file = path.join(resolvePaprUserDataPath(), "chats.db");
  try { await fs.access(file); } catch { return []; }
  const { start, end } = weekBounds(week);
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try { return db.prepare(sql).all(new Date(start).toISOString(), new Date(end).toISOString()) as T[]; } finally { db.close(); }
}

const RUNS_SQL = `SELECT chat_id AS id, COALESCE(turn_duration_ms, 0) AS ms FROM messages
  WHERE role = 'assistant' AND timestamp >= ? AND timestamp < ? AND (chat_id LIKE 'job:%' OR chat_id LIKE 'delegation:%')`;
const WORK_SQL = `SELECT turn_app_id AS app, turn_repo AS repo, SUM(COALESCE(turn_duration_ms, 0)) AS ms FROM messages
  WHERE role = 'assistant' AND timestamp >= ? AND timestamp < ? AND chat_id NOT LIKE 'job:%' AND chat_id NOT LIKE 'delegation:%'
  GROUP BY turn_app_id, turn_repo`;

async function readAgents(week: string): Promise<WeekExtras["agents"]> {
  const [rows, jobs] = await Promise.all([
    readChatsDb<RunRow>(RUNS_SQL, week),
    import("../JobsService.js").then((m) => m.getJobsService().listJobs()).catch(() => []),
  ]);
  return summarizeAgents(rows, new Map(jobs.map((j) => [j.id, j.name])));
}

async function readWork(week: string): Promise<WeekExtras["work"]> {
  const [rows, apps] = await Promise.all([
    readChatsDb<WorkRow>(WORK_SQL, week),
    import("../AppService.js").then((m) => m.getAppService().listApps()).catch(() => []),
  ]);
  return summarizeWork(rows, new Map(apps.map((a) => [a.id.toLowerCase(), a.title])));
}

async function readPeople(week: string): Promise<WeekExtras["people"]> {
  const { start, end } = weekBounds(week);
  const { listMentions } = await import("../collab/mentions.js");
  const [inbox, sent] = await Promise.all([listMentions("inbox", null).catch(() => []), listMentions("sent", null).catch(() => [])]);
  const done = (m: { status: string; updatedAt?: string; reply?: { at: string } | null }) => {
    const t = Date.parse(m.updatedAt ?? m.reply?.at ?? "");
    return m.status === "done" && t >= start && t < end;
  };
  const title = (m: { action: { title: string } | null; text: string }) => clip(plain(m.action?.title || m.text).replace(/\s+/g, " "), 80);
  const forThem = inbox.filter(done).map((m) => ({ name: first(m.fromName), title: title(m) })).slice(0, 8);
  const forYou = sent.filter(done).map((m) => ({ name: first(m.toName), title: title(m) })).slice(0, 8);
  return forThem.length || forYou.length ? { forThem, forYou } : undefined;
}

async function readLogs(week: string): Promise<WeekExtras["logs"]> {
  const { start } = weekBounds(week);
  const all = { highlights: [] as string[], decisions: [] as string[], quotes: [] as string[] };
  for (let i = 0; i < 7; i++) {
    const day = ymd(start + i * 86_400_000 + 12 * H);
    const md = await fs.readFile(path.join(getPaprWorkspaceDir(), "memory", `${day}.md`), "utf8").catch(() => "");
    const p = parseLog(md);
    all.highlights.push(...p.highlights); all.decisions.push(...p.decisions); all.quotes.push(...p.quotes);
  }
  const uniq = (a: string[], n: number) => [...new Set(a)].slice(0, n);
  const out = { highlights: uniq(all.highlights, 12), decisions: uniq(all.decisions, 6), quotes: uniq(all.quotes, 6) };
  return out.highlights.length || out.decisions.length ? out : undefined;
}

export async function readExtras(week: string): Promise<WeekExtras> {
  const soft = <T>(p: Promise<T>, what: string) => p.catch((e) => { console.warn(`[week-review] ${what}:`, (e as Error).message); return undefined; });
  const [agents, work, people, logs] = await Promise.all([
    soft(readAgents(week), "agents"), soft(readWork(week), "work"), soft(readPeople(week), "people"), soft(readLogs(week), "logs"),
  ]);
  return { ...(agents ? { agents } : {}), ...(work ? { work } : {}), ...(people ? { people } : {}), ...(logs ? { logs } : {}) };
}
