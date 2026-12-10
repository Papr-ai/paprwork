/**
 * Everything the Focus page reads and writes. All local gateway routes Papr Work owns: no app id,
 * no data-source lookup. Types mirror the gateway (focusGoals / workspaceGoals / workspaceTasks).
 */
import { getGatewayHttpBase } from "../../../utils/gatewayHttpBase";

export type Repeat = "daily" | "weekly";
export interface Signals { chats30?: number; hours7?: number; logDays?: number; openTasks?: number }
export interface MetricsItem { at?: string; source?: string; text?: string; url?: string; image?: string; domain?: string; impressions?: number; engagement?: number; value?: number; unit?: string }
export interface MetricsSource { ok: boolean; error?: string; profile?: { name?: string; handle?: string; url?: string; avatar?: string; followers?: number } }
export interface Metrics {
  updatedAt: string; summary: Record<string, number | null>; labels: Record<string, string>; hero?: string;
  sources?: Record<string, MetricsSource>; history?: (Record<string, number> & { date: string })[]; items?: MetricsItem[];
  display?: { format?: "usd" | "pts" | "percent"; label?: string; line?: string; chart?: { caption: string; bars: { label: string; value: number; tone?: string; title?: string }[] } };
}
export interface Tracker { status: "active" | "ready" | "needs_connect" | "buildable"; title: string; connected?: string[]; missing?: string[]; metrics?: Metrics }
export interface FocusGoal {
  id: string; title: string; origin: string; edited?: boolean; target?: string; due?: string; repeat?: Repeat; scope?: string;
  taskIds?: string[]; tracker?: Tracker; nextStep?: string; why: string; signals?: Signals;
}
export interface FocusState {
  three: FocusGoal[]; candidates: FocusGoal[]; source: "pen" | "user"; confirmed: boolean;
  alignedPct: number | null; evidence: string;
}
export interface FocusPick { id: string; goalId?: string; title?: string; target?: string; due?: string; repeat?: Repeat; scope?: string }

export interface WsGoal {
  id: string; title: string; status: string; level: string; confidence: string; priority: number; parent?: string;
  nextMilestone?: string; period?: string; closed?: string; outcome?: string; entities?: string[]; parentMissing?: boolean;
  children?: WsGoal[];
}
export interface GoalsResult { goals: WsGoal[]; tree: WsGoal[]; isEmpty: boolean; proposedCount: number; archive?: WsGoal[] }

export interface Task { id: string; title: string; status: string; owner: string; due: string | null; goal_id: string | null; entity_ref: string | null }
export interface TasksResult { tasks: Task[]; counts: { open: number; done: number } }

export interface BriefRow { date: string; brief_json: string }
export interface ReviewRow { item_key: string; status: "complete" | "irrelevant"; note: string | null; updated_at: string }

/**
 * Where the page runs. Papr Work: the local gateway + in-app chat. apps.papr.ai sets its own
 * (web/main.tsx): same routes under /focus-api, chat opens in the desktop app.
 */
export const focusEnv: {
  base: () => string; web: boolean;
  openChat: (message: string) => void;
  openEntity?: (ref: string) => void;
} = {
  base: () => getGatewayHttpBase(),
  web: false,
  openChat: (message) => window.dispatchEvent(new CustomEvent("papr-chat-open", { detail: { message } })),
};

const base = () => focusEnv.base();

async function call<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  // Reads stay "simple" requests (no preflight). Writes say who made them, for goal history.
  const headers: Record<string, string> = json !== undefined ? { "Content-Type": "application/json" } : {};
  if (rest.method && rest.method !== "GET") headers["x-papr-actor"] = "focus";
  const res = await fetch(`${base()}${path}`, { ...rest, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  // Gateway errors can arrive with HTTP 200 and an { error } body; treat both the same.
  if (!res.ok || (data && typeof data === "object" && "error" in data && data.error)) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

/** Did it work? A done item's goal number when it was checked off vs now (focusReadouts.ts). */
export interface Readout {
  key: string; goalId: string; title: string; label: string; before: number; doneOn: string; dueOn: string;
  after?: number | null; verdict?: "up" | "down" | "flat" | "no_data";
}

/** The weekly review, prepared by the gateway (focusWeeklyReview.ts). */
export type SelfReport = "yes" | "no" | "unsure";
export interface PreparedReview {
  cadence: "weekly" | "biweekly" | "monthly" | "off"; day: number; calendar?: "offered" | "added" | "declined";
  due: boolean; lastOn: string | null; nextOn: string | null; quiet: boolean;
  moved: { goalId: string; title: string; hours7: number; done: number }[];
  results: Readout[];
  unmeasured: { goalId: string; title: string; hours7: number; done: number }[];
  stuck: { goalId: string; title: string; why: string }[];
  fresh: { goalId: string; title: string; hours7: number }[];
}


/** Week in review (gateway weekReview/*): one story per week, newest first in the list. */
export interface WeekMoment {
  kind: "cover" | "stat" | "work" | "agents" | "people" | "decided" | "wins" | "quiet" | "next"; kicker: string; title: string; sub?: string; quote?: string;
  value?: number; unit?: string; decimals?: number; bars?: { label: string; value: number; peak?: boolean }[];
  items?: string[]; moves?: { goal: string; move: string }[]; ms?: number; goalId?: string;
}
export interface WeekStory { week: string; range: string; moments: WeekMoment[]; share: { headline: string; line: string }; art?: string | null; arts?: (string | null)[]; writer: string }
export interface WeekProgress { week: string; range: string; stage: "reading" | "writing" | "painting" | "done"; painted: number; total: number }
export interface WeekSummary { week: string; range: string; headline: string; hours: number; seen: boolean; art: boolean }

export const focusApi = {
  today: () => call<{ briefs: BriefRow[]; reviews: ReviewRow[] }>("/api/focus/today"),
  state: () => call<FocusState>("/api/workspace/focus"),
  goals: () => call<GoalsResult>("/api/workspace/goals"),
  tasks: () => call<TasksResult>("/api/workspace/tasks?status=all"),
  setTaskDone: (id: string, done: boolean) => call(`/api/workspace/tasks/${encodeURIComponent(id)}/done`, { method: "POST", json: { done } }),
  patchGoal: (id: string, body: Record<string, unknown>) => call(`/api/workspace/goals/${encodeURIComponent(id)}`, { method: "PATCH", json: body }),
  saveThree: (picks: FocusPick[]) => call<FocusState>("/api/workspace/focus", { method: "PUT", json: { picks, confirm: true } }),
  repick: () => call<FocusState>("/api/workspace/focus/repick", { method: "POST" }),
  startTracker: (goalId: string) => call("/api/workspace/focus/tracker", { method: "POST", json: { goalId } }),
  review: (key: string, body: { briefDate: string; section: string; itemType: string; title: string; status: string; note?: string; taskId?: string; why?: string; goalId?: string }) =>
    call(`/api/focus/reviews/${encodeURIComponent(key)}`, { method: "PUT", json: body }),
  unreview: (key: string, briefDate?: string) =>
    call(`/api/focus/reviews/${encodeURIComponent(key)}${briefDate ? `?date=${encodeURIComponent(briefDate)}` : ""}`, { method: "DELETE" }),
  readouts: (goal?: string) => call<{ rows: Readout[] }>(`/api/focus/readouts${goal ? `?goal=${encodeURIComponent(goal)}` : ""}`),
  weekReview: () => call<PreparedReview>("/api/focus/review"),
  reviewSettings: (body: { cadence?: string; day?: number; calendar?: string }) => call("/api/focus/review/settings", { method: "PUT", json: body }),
  finishReview: (body: { kept: string[]; closed: string[]; selfReports: Record<string, SelfReport>; skipped?: boolean }) =>
    call("/api/focus/review/done", { method: "POST", json: body }),
  weeks: (ensure = false) => call<{ weeks: WeekSummary[]; making?: string[]; progress?: WeekProgress[] }>(`/api/focus/weeks${ensure ? "?ensure=1" : ""}`),
  weekProgress: () => call<{ progress: WeekProgress[] }>("/api/focus/weeks-progress"),
  week: (week: string) => call<WeekStory>(`/api/focus/weeks/${week}`),
  generateWeek: (week: string, force = false) => call<WeekStory>(`/api/focus/weeks/${week}/generate`, { method: "POST", json: { force } }),
  weekSeen: (week: string) => call(`/api/focus/weeks/${week}/seen`, { method: "POST", json: {} }),
  weekArtUrl: (week: string, i = 0) => `${base()}/api/focus/weeks/${week}/art?i=${i}`,
  briefJob: () => call<{ jobId: string }>("/api/focus/brief-job", { method: "POST" }),
  runJob: (jobId: string) => call("/api/jobs/run", { method: "POST", json: { jobId, wait: false } }),
};

/** Open a new chat with a drafted message (same event mini-apps use via chat.open; the desktop app from the web). */
export function openChat(message: string): void {
  focusEnv.openChat(message);
}
