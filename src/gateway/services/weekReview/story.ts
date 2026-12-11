/**
 * Facts → story. The arc is decided here, in code, so it is the same every week:
 *
 *   cover   the week in one line                          (always)
 *   time    hours with Pen, the busiest day as a bar      (when there was time)
 *   work    which apps and repos that time went into      (2+ places)
 *   agents  what ran for you in the background            (3+ runs)
 *   goal    one card per priority goal that moved         (up to 2)
 *   people  who you came through for, who came through    (any finished asks)
 *   quiet   a priority goal that got no time              (dip before the peak — peak–end rule)
 *   decided what you decided, in your own words           (from the daily logs)
 *   peak    the week's best moment: most finished work    (wins card)
 *   next    three moves for this week, one per goal       (the end waits for a decision)
 *
 * Numbers on every card come from WeekFacts. A writer (writer.ts) may replace the words; it never
 * touches values, bars, items or the order. With no writer the fallback copy here is plain and true.
 */
import type { GoalWeek, Moment, Move, WeekFacts, WeekStory } from "./types.js";
import { DAY_NAMES } from "./weeks.js";

export interface Copy {
  cover?: { title: string; sub?: string };
  time?: { title: string; sub?: string };
  goals?: Record<string, { title: string; sub?: string }>;
  quiet?: { title: string; sub?: string };
  work?: { title: string; sub?: string };
  agents?: { title: string; sub?: string };
  people?: { title: string; sub?: string };
  decided?: { title: string; sub?: string };
  /** One of the facts' quotes, word for word. */
  quote?: string;
  peak?: { title: string; sub?: string };
  next?: { title: string; moves?: Move[] };
  share?: { headline: string };
}

const hrs = (h: number) => `${h}h`;
/** Shorten at a word, never mid-word. */
const short = (t: string, n = 42) => {
  if (t.length <= n) return t;
  const cut = t.lastIndexOf(" ", n - 1);
  return `${t.slice(0, cut > n / 2 ? cut : n - 1).replace(/[\s,;:·–—-]+$/, "")}…`;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The goal that carries the peak: most finished work, then most time. */
export function peakGoal(f: WeekFacts): GoalWeek | null {
  const moved = f.goals.filter((g) => g.tasksDone.length || g.closed);
  return moved.sort((a, b) => Number(b.closed) - Number(a.closed) || b.tasksDone.length - a.tasksDone.length || b.hours - a.hours)[0] ?? null;
}

export function quietGoal(f: WeekFacts): GoalWeek | null {
  return f.goals.find((g) => g.inThree && g.hours < 0.5 && !g.tasksDone.length) ?? null;
}

/** Is there anything to tell? A week with under 30 min and nothing finished is a quiet week. */
export const isEmptyWeek = (f: WeekFacts) => f.hours < 0.5 && !f.tasksDone && !f.goals.some((g) => g.closed);

export function baseMoves(f: WeekFacts): Move[] {
  return f.goals.filter((g) => g.inThree).slice(0, 3).map((g) => ({
    goal: short(g.title, 28),
    move: f.nextTasks[g.goalId]?.[0] ? short(f.nextTasks[g.goalId][0], 48) : g.hours < 0.5 ? "Give it one focused hour" : "Pick the next step",
  }));
}

export function buildStory(f: WeekFacts, copy: Copy = {}, writer = "facts"): WeekStory {
  const moments: Moment[] = [];
  const peakDay = f.days.findIndex((d) => d.peak);
  const peak = peakGoal(f);
  const quiet = quietGoal(f);

  moments.push({
    kind: "cover", kicker: `Your week · ${f.range}`, ms: 4200,
    title: copy.cover?.title ?? (peak ? `${short(peak.title, 30)} moved.` : f.hours >= 0.5 ? `${hrs(f.hours)} with Pen.` : "A quiet week."),
    sub: copy.cover?.sub ?? (f.tasksDone ? `${plural(f.tasksDone, "thing")} finished.` : undefined),
  });

  if (f.hours >= 0.5) {
    moments.push({
      kind: "stat", kicker: "Your time", value: f.hours, decimals: 1, unit: "h with Pen", bars: f.days,
      title: copy.time?.title ?? (peakDay >= 0 ? `${DAY_NAMES[peakDay]} was your biggest day.` : "Where your time went."),
      sub: copy.time?.sub ?? (f.topChats[0] ? `Mostly ${short(f.topChats[0].title, 40)}.` : undefined),
    });
  }

  for (const g of f.goals.filter((x) => x.inThree && x.hours >= 0.5 && x !== peak).slice(0, 2)) {
    const c = copy.goals?.[g.goalId];
    moments.push({
      kind: "stat", kicker: short(g.title, 40), goalId: g.goalId, value: g.hours, decimals: 1, unit: "h this week",
      title: c?.title ?? (g.chats[0] ? `${short(g.chats[0], 32)} kept moving.` : "Steady time went in."),
      sub: c?.sub ?? (g.tasksDone.length ? `${plural(g.tasksDone.length, "task")} done.` : undefined),
    });
  }

  if (f.work && f.work.length >= 2) {
    moments.push({
      kind: "work", kicker: "Where it went", items: f.work.slice(0, 4).map((w) => `${w.name} · ${hrs(w.hours)}`),
      title: copy.work?.title ?? `Mostly ${short(f.work[0].name, 32)}.`, sub: copy.work?.sub,
    });
  }

  if (f.agents && f.agents.runs >= 3) {
    moments.push({
      kind: "agents", kicker: "Your agents", value: f.agents.runs, unit: f.agents.runs === 1 ? "run for you" : "runs for you",
      items: f.agents.top.map((t) => `${t.name} · ${plural(t.runs, "run")}`),
      title: copy.agents?.title ?? (f.agents.hours >= 0.5 ? `${hrs(f.agents.hours)} done for you.` : "Your agents kept going."),
      sub: copy.agents?.sub,
    });
  }

  const p = f.people;
  if (p && (p.forThem.length || p.forYou.length)) {
    const names = [...new Set([...p.forThem, ...p.forYou].map((x) => x.name))];
    moments.push({
      kind: "people", kicker: "People", value: names.length, unit: names.length === 1 ? "person" : "people",
      items: [...p.forThem.map((x) => `For ${x.name}: ${x.title}`), ...p.forYou.map((x) => `${x.name} did: ${x.title}`)].slice(0, 4),
      title: copy.people?.title ?? (p.forThem.length ? `You came through for ${names.slice(0, 2).join(" and ")}.` : "Your team moved things for you."),
      sub: copy.people?.sub,
    });
  }

  if (quiet) {
    moments.push({
      kind: "quiet", kicker: short(quiet.title, 40), goalId: quiet.goalId, ms: 4800,
      title: copy.quiet?.title ?? "This one went quiet.",
      sub: copy.quiet?.sub ?? "No time last week. One focused hour gets it back.",
    });
  }

  const logs = f.logs;
  const calls = logs?.decisions.length ? logs.decisions : logs && logs.highlights.length >= 2 ? logs.highlights : [];
  if (calls.length) {
    const quote = copy.quote && logs!.quotes.includes(copy.quote) ? copy.quote : logs!.quotes[0];
    moments.push({
      kind: "decided", kicker: logs!.decisions.length ? "What you decided" : "What you worked on", items: calls.slice(0, 4),
      title: copy.decided?.title ?? (logs!.decisions.length ? "The calls you made." : "What filled the week."), sub: copy.decided?.sub,
      ...(quote ? { quote } : {}),
    });
  }

  if (!peak && f.finished.length) {
    const n = f.tasksDone;
    moments.push({
      kind: "wins", kicker: "What you finished", ms: 7500, items: f.finished.slice(-4), value: n, unit: n === 1 ? "thing finished" : "things finished",
      title: copy.peak?.title ?? "Small wins add up.", sub: copy.peak?.sub,
    });
  }

  if (peak) {
    const n = peak.tasksDone.length;
    moments.push({
      kind: "wins", kicker: short(peak.title, 40), goalId: peak.goalId, ms: 7500, items: peak.tasksDone.slice(0, 4),
      ...(n ? { value: n, unit: n === 1 ? "thing finished" : "things finished" } : {}),
      title: copy.peak?.title ?? (peak.closed ? "You closed this goal." : "Your best moment of the week."),
      sub: copy.peak?.sub,
    });
  }

  const moves = copy.next?.moves?.length ? copy.next.moves.slice(0, 3) : baseMoves(f);
  moments.push({ kind: "next", kicker: "This week", title: copy.next?.title ?? "Three moves this week.", moves });

  const headline = copy.share?.headline ?? (peak?.tasksDone.length ? `${plural(peak.tasksDone.length, "thing")} finished for one goal`
    : f.tasksDone ? `${plural(f.tasksDone, "thing")} finished` : `${hrs(f.hours)} of focused work`);
  return { week: f.week, range: f.range, moments, share: { headline, line: `${hrs(f.hours)} of focused work · ${f.range}` }, writer };
}
