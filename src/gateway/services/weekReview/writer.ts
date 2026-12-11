/**
 * The words. One model call on the user's own Claude/ChatGPT connection (modelCall.ts, same auth and
 * fallbacks as chat), given only the week's facts. It returns JSON copy; code keeps the numbers.
 *
 * Guardrails (LLM summaries invent details; recaps that feel generic get ignored):
 *  - Any line with a number that is not in the facts is dropped and the fallback line is used.
 *  - Lines are capped (title 80, sub 140 chars); moves must name a goal from the three.
 *  - No model connected, or the call fails → the fallback copy in story.ts. The story still ships.
 */
import type { Copy } from "./story.js";
import type { WeekFacts } from "./types.js";

const SYSTEM = `You write a short, personal "week in review" for one person, from facts about their last week of work.
Voice: warm, specific, plain. Second person ("you"). Like a coach who read their week, not a dashboard.
This is a presentation, one slide per card, read in seconds. Fewer words always win.
Rules:
- Use ONLY the facts given. Never invent people, companies, numbers, outcomes or feelings.
- Name real things from the facts (goal names, chat titles, finished tasks). Specific beats general.
- Do not repeat numbers in titles unless the number is in the facts exactly. Prefer no numbers in titles.
- Titles: max 6 words (about 40 characters). A slide headline, not a sentence. No emoji, no exclamation marks.
  Good: "The Founder OS pilot unblocked". Bad: "One decision made in an otherwise quiet week".
- sub: one short line, max 12 words (about 80 characters). No dashes joining two thoughts. Omit it if the title says enough.
- The quiet card is honest and kind: name what stalled, suggest one small way back, never shame.
- Moves are concrete next actions for THIS week, one per goal, max 8 words, starting with a verb.
What each card shows (write words for that card only):
- cover: the whole week in one headline. sub: what it added up to.
- time: hours with Pen and the shape of the week (busiest day, quiet days).
- goals.<goalId>: one priority goal that got time: what moved on it.
- quiet: the priority goal(s) with no time. Honest, kind, one small way back.
- work: the apps and repos your time went into (workPlaces). Say what that work was for, using the daily-log highlights.
- agents: background runs (agentRuns). What ran for them while they did other things; name the top jobs.
- people: asks they finished for teammates (forThem) and teammates finished for them (forYou). Warm, name people.
- decided: the decisions from the daily logs. Name the most important call. If there are none, say what the week was about from the highlights.
- quote: copy ONE line from quotes exactly, character for character, the most telling one. Omit if none fits.
The dailyLog highlights say what the week was really about: use them to make the cover and peak specific.
- peak: the finished-work card. The card already lists finishedThisWeek, so the title says what that work adds up to (name the theme, e.g. "Security and pricing got cleaned up"), not about time or days. Never say the task names are missing.
- next: one move per priority goal for this week. Prefer that goal's nextOpenTasks, rewritten short.
Return JSON only, no prose, matching:
{"cover":{"title":"","sub":""},"time":{"title":"","sub":""},"work":{"title":"","sub":""},"agents":{"title":"","sub":""},
 "people":{"title":"","sub":""},"decided":{"title":"","sub":""},"quote":"","goals":{"<goalId>":{"title":"","sub":""}},
 "quiet":{"title":"","sub":""},"peak":{"title":"","sub":""},"next":{"title":"","moves":[{"goal":"","move":""}]},
 "share":{"headline":""}}
Omit keys you have nothing true to say about.`;

/** Numbers a line may mention: everything in the facts, plus small counting words. */
export function allowedNumbers(f: WeekFacts): Set<string> {
  const out = new Set<string>(["1", "2", "3"]);
  const add = (n: number) => { out.add(String(n)); out.add(String(Math.round(n))); out.add(n.toFixed(1)); };
  add(f.hours); add(f.chats); add(f.tasksDone); add(f.briefItemsDone);
  for (const d of f.days) add(d.value);
  for (const g of f.goals) { add(g.hours); add(g.tasksDone.length); }
  for (const c of f.topChats) add(c.hours);
  const text = JSON.stringify(f);
  for (const m of text.matchAll(/\d+(?:\.\d+)?/g)) out.add(m[0]);
  return out;
}

/** True when every number in the line appears in the facts. */
export function grounded(line: string, allowed: Set<string>): boolean {
  return [...line.matchAll(/\d+(?:[.,]\d+)?/g)].every((m) => allowed.has(m[0].replace(",", "")));
}

/** The model may shorten a goal name; accept it when the first two words match. */
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
export const sameGoal = (title: string, named: string) => { const a = words(title), b = words(named); return b.length > 0 && a.slice(0, 2).join(" ") === b.slice(0, 2).join(" "); };
const clip = (s: unknown, n: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, n) : "");
/** Slide text: must fit as written. Never cut mid-word: too long = the line isn't used (the plain copy shows instead). */
export const fits = (s: unknown, max: number): string => {
  const t = typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
  return t && t.length <= max ? t : "";
};
export const TITLE_MAX = 48, SUB_MAX = 96;

/** Keep only lines that are present, short and grounded. Pure, unit-tested. */
export function sanitizeCopy(raw: unknown, f: WeekFacts): Copy {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const ok = allowedNumbers(f);
  const line = (o: unknown): { title: string; sub?: string } | undefined => {
    if (!o || typeof o !== "object") return undefined;
    const x = o as Record<string, unknown>;
    const title = fits(x.title, TITLE_MAX), sub = fits(x.sub, SUB_MAX);
    if (!title || !grounded(title, ok)) return undefined;
    return sub && grounded(sub, ok) ? { title, sub } : { title };
  };
  const goalIds = new Set(f.goals.map((g) => g.goalId));
  const threeTitles = f.goals.filter((g) => g.inThree).map((g) => g.title.toLowerCase());
  const goals: NonNullable<Copy["goals"]> = {};
  for (const [id, v] of Object.entries((r.goals as Record<string, unknown>) ?? {})) {
    const l = goalIds.has(id) ? line(v) : undefined;
    if (l) goals[id] = l;
  }
  const next = r.next as { title?: unknown; moves?: unknown } | undefined;
  const moves = Array.isArray(next?.moves)
    ? next.moves.map((m) => ({ goal: clip((m as Record<string, unknown>)?.goal, 40), move: fits((m as Record<string, unknown>)?.move, 60) }))
      .filter((m) => m.goal && m.move && grounded(m.move, ok) && threeTitles.some((t) => sameGoal(t, m.goal)))
      .slice(0, 3)
    : [];
  const headline = fits((r.share as Record<string, unknown> | undefined)?.headline, TITLE_MAX);
  return {
    cover: line(r.cover), time: line(r.time), quiet: line(r.quiet), peak: line(r.peak),
    work: line(r.work), agents: line(r.agents), people: line(r.people), decided: line(r.decided),
    ...(typeof r.quote === "string" && f.logs?.quotes.includes(r.quote) ? { quote: r.quote } : {}),
    ...(Object.keys(goals).length ? { goals } : {}),
    ...(next && (fits(next.title, TITLE_MAX) || moves.length) ? { next: { title: grounded(fits(next.title, TITLE_MAX), ok) ? fits(next.title, TITLE_MAX) || "Three moves for this week." : "Three moves for this week.", moves } } : {}),
    ...(headline && grounded(headline, ok) ? { share: { headline } } : {}),
  };
}

export function parseJson(text: string): unknown {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e <= s) return null;
  try { return JSON.parse(text.slice(s, e + 1)); } catch { return null; }
}

/** The JSON is ~500 tokens; the rest is room for reasoning models (GPT-5.6 Sol used all of 1200 thinking). */
export const WRITER_MAX_TOKENS = 4000;

export type CallFn = (input: { system: string; prompt: string; maxTokens: number }) => Promise<{ text: string; provider: string; model: string }>;

/** Your default model first (modelCall already retries a ChatGPT plan refusal on your API key / Papr proxy); then Claude, then GPT 5.5. */
const FALLBACKS: { provider: string; model: string }[] = [
  { provider: "anthropic", model: "claude-sonnet-4-6" }, { provider: "openai", model: "gpt-5.5" },
];
const defaultCall: CallFn = async (input) => {
  const { callModel } = await import("../llm/modelCall.js");
  let last: unknown;
  for (const pick of [{}, ...FALLBACKS]) {
    try {
      const res = await callModel({ ...input, ...pick, cache: true } as Parameters<typeof callModel>[0]);
      // A reasoning model can spend the whole budget thinking and return nothing: that's a miss, not copy.
      if (parseJson(res.text) === null) throw new Error(`${res.provider}/${res.model} returned no JSON (${res.text.length} chars)`);
      return res;
    } catch (e) { last = e; console.warn("[week-review] writer model failed, trying next:", (e as Error).message.slice(0, 160)); }
  }
  throw last;
};

export async function writeCopy(f: WeekFacts, call: CallFn = defaultCall): Promise<{ copy: Copy; writer: string }> {
  const facts = {
    week: f.range, hoursWithPen: f.hours, busiestDays: f.days, chats: f.chats, tasksFinished: f.tasksDone,
    topChats: f.topChats.map((c) => ({ title: c.title, hours: c.hours })),
    goals: f.goals.map((g) => ({ goalId: g.goalId, title: g.title, priority: g.inThree, hours: g.hours, finished: g.tasksDone, closed: g.closed, chats: g.chats })),
    nextOpenTasks: f.nextTasks,
    finishedThisWeek: f.finished,
    workPlaces: f.work, agentRuns: f.agents, people: f.people,
    dailyLog: f.logs ? { highlights: f.logs.highlights, decisions: f.logs.decisions } : undefined, quotes: f.logs?.quotes,
  };
  try {
    const res = await call({ system: SYSTEM, prompt: `Facts about last week:\n${JSON.stringify(facts, null, 1)}`, maxTokens: WRITER_MAX_TOKENS });
    const copy = sanitizeCopy(parseJson(res.text), f);
    // Nothing usable survived: the story is the plain copy, so say so instead of naming the model.
    return { copy, writer: Object.keys(copy).length ? `${res.provider}/${res.model}` : "facts" };
  } catch (err) {
    console.warn("[week-review] writer unavailable, using plain copy:", (err as Error).message.slice(0, 200));
    return { copy: {}, writer: "facts" };
  }
}
