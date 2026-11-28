/**
 * Goal ids (G1, G7 → G3 → G1) are how the brief job and IDENTITY.md link work to goals. People don't
 * know what they mean, so Focus never shows them: "(G2)" becomes "for your #2 goal, Update pricing plans".
 * The raw text stays on the item (_raw*) so reviews and readouts still find the goal.
 */
import type { Brief, BriefItem } from "./brief";
import type { FocusGoal, GoalsResult } from "./focusApi";

export interface GoalName { title: string; rank?: number }
export type GoalNames = Map<string, GoalName>;

const ID = /\bG\d+\b/g;
const RANGE = /\s*\(?\bG\d+\s*[–-]\s*G?n\b\)?/g;
const CHAIN = /\s*\(\s*G\d+(?:\s*(?:→|->|>)\s*G\d+)*\s*\)/g;

/** Every known goal by id; the three carry their place ("your #1 goal"). */
export function goalNames(three: FocusGoal[], goals: GoalsResult | null): GoalNames {
  const m: GoalNames = new Map();
  for (const g of goals?.goals ?? []) m.set(g.id, { title: g.title });
  for (const g of goals?.archive ?? []) if (!m.has(g.id)) m.set(g.id, { title: g.title });
  // A pick's id is the goal id for goals from IDENTITY.md, so the three's ranks land on the right goal.
  three.forEach((g, i) => m.set(g.id, { title: m.get(g.id)?.title ?? g.title, rank: i + 1 }));
  return m;
}

const quote = (t: string) => `“${t.length > 60 ? `${t.slice(0, 57).trimEnd()}…` : t}”`;

/** "your #1 goal, “Update pricing plans”", or just the goal's name when it isn't one of your three. */
export function goalPhrase(id: string, names: GoalNames): string {
  const g = names.get(id);
  if (!g) return "another goal";
  return g.rank ? `your #${g.rank} goal, ${quote(g.title)}` : quote(g.title);
}

/** Chip text: "Goal #1 · Update pricing plans", or the name alone outside your three. */
export function goalLabelOf(id: string, names: GoalNames): string | undefined {
  const g = names.get(id);
  if (!g) return undefined;
  return g.rank ? `Goal #${g.rank} · ${g.title}` : g.title;
}

/** First goal id in a text: the leaf of a chain, or the "(G2)" in a title. */
export function firstGoalId(...texts: Array<string | undefined>): string | null {
  for (const t of texts) { const m = t?.match(/\bG\d+\b/); if (m) return m[0]; }
  return null;
}

/** "Send metrics to Dale (G2)" → "Send metrics to Dale". The goal shows as a chip instead. */
export function stripGoalIds(text: string): string {
  return text.replace(CHAIN, "").replace(RANGE, "").replace(/\s*[·—-]\s*$/, "").trim();
}

/** Body text: "(G7 → G3 → G1)" → "(for your #1 goal, “…”)"; a bare "G3" → its name. */
export function nameGoals(text: string | undefined, names: GoalNames): string | undefined {
  if (!text) return text;
  return text
    .replace(CHAIN, (chain) => ` (for ${goalPhrase(chain.match(/G\d+/)![0], names)})`)
    .replace(RANGE, "")
    .replace(ID, (id) => goalPhrase(id, names))
    .replace(/\s{2,}/g, " ")
    .trim();
}

function nameItem(i: BriefItem, names: GoalNames): BriefItem {
  const goalId = i.goal_id || firstGoalId(i.title, i.why, i.subject, i.message);
  return {
    ...i,
    _rawTitle: i.title ?? i.subject ?? i.label ?? i.message,
    _rawWhy: i.why,
    _goalId: goalId ?? undefined,
    _goalLabel: goalId ? goalLabelOf(goalId, names) : undefined,
    title: i.title && stripGoalIds(i.title),
    subject: nameGoals(i.subject && stripGoalIds(i.subject), names),
    message: nameGoals(i.message, names),
    // The chip names the goal, so the chain in "why" goes; any other id is spelled out.
    why: nameGoals(goalId ? i.why?.replace(CHAIN, "") : i.why, names),
    action: nameGoals(i.action, names),
    bullets: i.bullets?.map((b) => nameGoals(b, names) ?? b),
  };
}

/** The brief as people read it: goal names, never ids. */
export function nameBrief(brief: Brief | null, names: GoalNames): Brief | null {
  if (!brief) return brief;
  return {
    ...brief,
    hero: { ...brief.hero, subtitle: nameGoals(brief.hero.subtitle, names) },
    sections: brief.sections.map((s) => (s.items ? { ...s, items: s.items.map((i) => nameItem(i, names)) } : s)),
  };
}
