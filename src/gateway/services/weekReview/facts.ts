/**
 * What happened last week, from what Papr already records. No model, no guessing:
 *
 *   chats.db       assistant turn time per local day and per chat (jobs and delegations excluded),
 *                  the same hours Focus shows as "this week".
 *   attribution    workspace/goals/attribution.json maps chats to goals (Jev, cached).
 *   Focus DB       tasks completed in the week (with their goal), goals closed, brief items checked off.
 *   Focus three    which goals were the user's priorities, and their open tasks (next week's moves).
 *   sources.ts     agent runs, apps/repos worked on, people helped, the daily logs (decisions, quotes).
 *
 * Every reader fails soft to "no signal": a missing file gives an empty week, never an error.
 */
import { promises as fs } from "fs";
import path from "path";
import { getPaprWorkspaceDir } from "../../../core/utils/paprRoot.js";
import { resolvePaprUserDataPath } from "../../../core/utils/paprWorkspace.js";
import type { Bar, GoalWeek, WeekFacts } from "./types.js";
import { DAY_LABELS, rangeLabel, weekBounds } from "./weeks.js";

export interface ChatRow { id: string; title: string | null; day: number; ms: number }
export interface TaskRow { title: string; goalId: string | null; completedAt: string }
export interface GoalRow { id: string; title: string; status?: string | null; closedAt?: string | null }

export interface RawWeek {
  week: string;
  chats: ChatRow[];
  /** chat id → goal id (null = no goal) */
  chatGoal: Map<string, string | null>;
  tasks: TaskRow[];
  goals: GoalRow[];
  three: { id: string; title: string; openTasks: string[] }[];
  briefItemsDone: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const cleanTitle = (t: string | null) => (t ?? "").replace(/\s+/g, " ").trim().slice(0, 90) || "Untitled chat";
/** One line on a card: cut at a word, with an ellipsis. */
const clipLine = (t: string, n = 96) => (t.length <= n ? t : `${t.slice(0, t.lastIndexOf(" ", n - 1) > 40 ? t.lastIndexOf(" ", n - 1) : n - 1).trimEnd()}…`);
/** Default titles say nothing about the work, so they never reach a card. */
export const isNamed = (t: string) => !/^(new chat|untitled( chat)?|chat)$/i.test(t.trim());
/** Internal goal ids ("(G6)", "goal G6") never reach a card. */
export const plain = (t: string) => t.replace(/\s*\((?:G\d+(?:\s*[→>-]+\s*G\d+)*)\)/g, "").replace(/\b(proposed )?goal G\d+\b\s*/gi, "").replace(/\s{2,}/g, " ").trim();

/** Pure: turn raw rows into the week's facts. Unit-tested without any files. */
export function buildFacts(raw: RawWeek): WeekFacts {
  const dayMs = [0, 0, 0, 0, 0, 0, 0];
  const perChat = new Map<string, { title: string; ms: number }>();
  for (const c of raw.chats) {
    if (c.day < 0 || c.day > 6 || !(c.ms > 0)) continue;
    dayMs[c.day] += c.ms;
    const p = perChat.get(c.id) ?? { title: cleanTitle(c.title), ms: 0 };
    p.ms += c.ms;
    perChat.set(c.id, p);
  }
  const hoursByDay = dayMs.map((ms) => round1(ms / 3_600_000));
  const peak = Math.max(...hoursByDay);
  const days: Bar[] = hoursByDay.map((value, i) => ({ label: DAY_LABELS[i], value, ...(peak > 0 && value === peak ? { peak: true } : {}) }));
  const chats = [...perChat.entries()].map(([id, c]) => ({ id, title: c.title, hours: round1(c.ms / 3_600_000), goalId: raw.chatGoal.get(id) ?? null }))
    .filter((c) => c.hours >= 0.1).sort((a, b) => b.hours - a.hours);

  const titles = new Map(raw.goals.map((g) => [g.id, g.title]));
  for (const t of raw.three) titles.set(t.id, t.title);
  const threeIds = new Set(raw.three.map((t) => t.id));
  const byGoal = new Map<string, GoalWeek>();
  const goal = (id: string): GoalWeek | null => {
    if (!titles.has(id)) return null;
    if (!byGoal.has(id)) byGoal.set(id, { goalId: id, title: titles.get(id)!, hours: 0, tasksDone: [], inThree: threeIds.has(id), chats: [], closed: false });
    return byGoal.get(id)!;
  };
  for (const c of chats) {
    const g = c.goalId ? goal(c.goalId) : null;
    if (!g) continue;
    g.hours = round1(g.hours + c.hours);
    if (g.chats.length < 3 && isNamed(c.title)) g.chats.push(c.title);
  }
  for (const t of raw.tasks) {
    const g = t.goalId ? goal(t.goalId) : null;
    if (g && g.tasksDone.length < 6) g.tasksDone.push(clipLine(plain(t.title)));
  }
  const { start, end } = weekBounds(raw.week);
  for (const r of raw.goals) {
    const at = r.closedAt ? Date.parse(r.closedAt) : NaN;
    if (r.status === "done" && at >= start && at < end) { const g = goal(r.id); if (g) g.closed = true; }
  }
  for (const t of raw.three) goal(t.id);
  const goals = [...byGoal.values()].sort((a, b) => Number(b.inThree) - Number(a.inThree) || b.hours - a.hours);

  return {
    week: raw.week,
    range: rangeLabel(raw.week),
    hours: round1(hoursByDay.reduce((a, b) => a + b, 0)),
    days,
    chats: chats.length,
    topChats: chats.filter((c) => isNamed(c.title)).slice(0, 8).map(({ title, hours, goalId }) => ({ title, hours, goalId })),
    goals,
    tasksDone: raw.tasks.length,
    finished: raw.tasks.map((t) => clipLine(plain(t.title))).filter(Boolean).slice(-8),
    briefItemsDone: raw.briefItemsDone,
    nextTasks: Object.fromEntries(raw.three.map((t) => [t.id, t.openTasks.map(plain).filter((x) => x && !/^confirm or correct\b/i.test(x)).slice(0, 5)])),
  };
}

/** Assistant turn time per chat per local day of the week, from chats.db (read-only). */
async function readChats(week: string): Promise<ChatRow[]> {
  const file = path.join(resolvePaprUserDataPath(), "chats.db");
  try { await fs.access(file); } catch { return []; }
  const { start, end } = weekBounds(week);
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare(
      `SELECT m.chat_id AS id, c.title AS title, m.timestamp AS at, COALESCE(m.turn_duration_ms, 0) AS ms
         FROM messages m JOIN chats c ON c.id = m.chat_id
        WHERE m.role = 'assistant' AND m.timestamp >= ? AND m.timestamp < ?
          AND c.id NOT LIKE 'job:%' AND c.id NOT LIKE 'delegation:%'`,
    ).all(new Date(start).toISOString(), new Date(end).toISOString()) as Array<{ id: string; title: string | null; at: string; ms: number }>;
    return rows.map((r) => ({ id: r.id, title: r.title, ms: r.ms, day: (new Date(r.at).getDay() + 6) % 7 }));
  } finally {
    db.close();
  }
}

async function readChatGoals(): Promise<Map<string, string | null>> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(getPaprWorkspaceDir(), "goals", "attribution.json"), "utf8")) as { items?: Record<string, { goal: string | null; p?: number }> };
    const out = new Map<string, string | null>();
    for (const [k, v] of Object.entries(raw.items ?? {})) if (k.startsWith("chat:")) out.set(k.slice(5), (v.p ?? 1) >= 0.7 ? v.goal : null);
    return out;
  } catch {
    return new Map();
  }
}

async function readFocusRows(week: string): Promise<Pick<RawWeek, "tasks" | "goals" | "briefItemsDone">> {
  const { start, end } = weekBounds(week);
  const from = new Date(start).toISOString(), to = new Date(end).toISOString();
  try {
    const { ensureFocusDb, focusQuery } = await import("../focusDb.js");
    await ensureFocusDb();
    const [tasks, goals, briefs] = await Promise.all([
      focusQuery("SELECT title, goal_id AS goalId, completed_at AS completedAt FROM tasks WHERE status = 'done' AND completed_at >= ? AND completed_at < ? ORDER BY completed_at", [from, to]),
      focusQuery(
        "SELECT g.id, g.title, g.status, (SELECT MAX(h.changed_at) FROM goal_history h WHERE h.goal_id = g.id AND h.field = 'status' AND h.new_value = 'done') AS closedAt FROM goals g",
      ),
      focusQuery("SELECT COUNT(*) AS n FROM brief_reviews WHERE status = 'complete' AND updated_at >= ? AND updated_at < ?", [from.slice(0, 19).replace("T", " "), to.slice(0, 19).replace("T", " ")]),
    ]);
    return { tasks: tasks as unknown as TaskRow[], goals: goals as unknown as GoalRow[], briefItemsDone: Number(briefs[0]?.n ?? 0) };
  } catch (err) {
    console.warn("[week-review] Focus DB unreadable:", (err as Error).message);
    return { tasks: [], goals: [], briefItemsDone: 0 };
  }
}

async function readThree(): Promise<RawWeek["three"]> {
  try {
    const { getFocus } = await import("../focusGoals.js");
    const state = await getFocus();
    const { focusQuery } = await import("../focusDb.js");
    return Promise.all(state.three.map(async (g) => {
      const open = await focusQuery("SELECT title FROM tasks WHERE status = 'open' AND goal_id = ? ORDER BY CASE WHEN due IS NULL THEN 1 ELSE 0 END, due LIMIT 5", [g.id]).catch(() => []);
      return { id: g.id, title: g.title, openTasks: open.map((r) => String(r.title)) };
    }));
  } catch {
    return [];
  }
}

export async function readWeekFacts(week: string): Promise<WeekFacts> {
  const [chats, chatGoal, focus, three] = await Promise.all([
    readChats(week).catch((e) => { console.warn("[week-review] chats.db unreadable:", (e as Error).message); return []; }),
    readChatGoals(), readFocusRows(week), readThree(),
  ]);
  const extras = await import("./sources.js").then((m) => m.readExtras(week)).catch(() => ({}));
  return { ...buildFacts({ week, chats, chatGoal, three, ...focus }), ...extras };
}
