/**
 * Pen's tab sort for Tab groups: which of Your three goals (or Product / Operations) each open tab
 * belongs to. One Jev `choice` per tab; below ACCEPT the tab goes to "Not sure" instead of a guess.
 * Without Jev (offline, no key) a plain word match against goal titles + "counts as" scopes is used.
 */
import type { JevFn } from "./focusAttribution.js";

export interface SortTab { id: string; title: string; type?: string }
export interface SortGoal { id: string; title: string; scope?: string }
export interface SuggestedGroup { key: string; name: string; goal?: string; tabIds: string[] }
/** A group the person already has. Its tabs stay put; Pen can add more to it. */
export interface ExistingGroup { id: string; name: string; tabIds: string[] }
export interface SortResult { groups: SuggestedGroup[]; unsure: string[]; via: "jev" | "words" }

export const ACCEPT = 0.6;
/** Below ACCEPT, still place the tab if its best group is at least this likely and beats "none of these". */
export const LEAN = 0.3;
const BATCH = 20;
const NONE = "NONE";
const MAX_TABS = 200;

const BUCKETS: Array<{ key: string; name: string; describe: string; words: string[] }> = [
  { key: "product", name: "Product", describe: "Building and shipping the product: code, releases, PRs, design, bugs, incidents, app prototypes, customer data",
    words: ["release", "pr", "bug", "design", "prototype", "sev", "incident", "deploy", "code", "build", "ux", "api", "harness", "retention", "l28"] },
  { key: "ops", name: "Operations", describe: "Running the company: finance, books, legal, compliance, HR, accounts, admin, signing documents",
    words: ["books", "finance", "p&l", "invoice", "brex", "legal", "patent", "hipaa", "compliance", "training", "sign", "tax", "payroll", "microsoft", "admin"] },
];

/** Words that say nothing about a goal (every tab title here says "Papr"). */
const STOP = new Set(["papr", "the", "and", "for", "new", "chat", "with", "from", "your", "app", "status", "update", "review", "draft"]);
const words = (s: string): string[] =>
  s.toLowerCase().replace(/^g\d+\s+/, "").split(/[^a-z0-9&]+/).filter((w) => (w.length > 2 || w === "pr") && !STOP.has(w));
const cleanGoal = (t: string) => t.replace(/^G\d+\s+/, "").trim();

function byWords(tab: SortTab, goals: SortGoal[]): string | null {
  const t = new Set(words(tab.title));
  let best: string | null = null;
  let score = 0;
  for (const g of goals) {
    const hit = words(`${g.title} ${g.scope ?? ""}`).filter((w) => t.has(w)).length;
    if (hit > score) { best = g.id; score = hit; }
  }
  if (best) return best;
  for (const b of BUCKETS) if (b.words.some((w) => t.has(w))) return b.key;
  return null;
}

/**
 * The group a tab goes to. Placed when the best real group is a clear call (>= ACCEPT), or when it is
 * at least LEAN and beats "none of these": a likely group the person can move beats a pile of "Not sure".
 */
export function pick(a: { choice?: string; confidence?: number; probabilities?: Record<string, number> } | undefined, keys: Set<string>): string | null {
  if (!a) return null;
  const probs = a.probabilities;
  if (!probs) return a.choice && a.choice !== NONE && keys.has(a.choice) && (a.confidence ?? 0) >= ACCEPT ? a.choice : null;
  let best: string | null = null;
  for (const k of keys) if ((probs[k] ?? 0) > (best ? probs[best] ?? 0 : 0)) best = k;
  if (!best) return null;
  const p = probs[best] ?? 0;
  return p >= ACCEPT || (p >= LEAN && p > (probs[NONE] ?? 0)) ? best : null;
}

export async function suggestTabGroups(tabsIn: SortTab[], goalsIn: SortGoal[], jev: JevFn | null, existingIn: ExistingGroup[] = []): Promise<SortResult> {
  const valid = tabsIn.filter((t) => t && typeof t.id === "string" && typeof t.title === "string");
  const titleOf = new Map(valid.map((t) => [t.id, t.title]));
  // Re-sort keeps your groups: their tabs stay where you put them; only tabs in no group are sorted.
  const existing = existingIn.filter((g) => g && typeof g.id === "string" && typeof g.name === "string" && Array.isArray(g.tabIds))
    .map((g) => ({ id: g.id, name: g.name, tabIds: g.tabIds.filter((id) => titleOf.has(id)) }));
  const kept = new Set(existing.flatMap((g) => g.tabIds));
  const tabs = valid.filter((t) => !kept.has(t.id)).slice(0, MAX_TABS);
  const mine = new Set(existing.map((g) => g.name.trim().toLowerCase()));
  // A goal you already made a group for is that group, not a second one.
  const goals = goalsIn.slice(0, 3).filter((g) => !mine.has(cleanGoal(g.title).toLowerCase()));
  const criteria: Record<string, string> = {};
  for (const g of existing) {
    const sample = g.tabIds.slice(0, 6).map((id) => titleOf.get(id)).join("; ");
    criteria[g.id] = `The person's own group "${g.name}"${sample ? `, which already holds: ${sample}` : ""}`;
  }
  for (const g of goals) criteria[g.id] = g.scope ? `${cleanGoal(g.title)}. Counts: ${g.scope}` : cleanGoal(g.title);
  for (const b of BUCKETS) if (!mine.has(b.name.toLowerCase())) criteria[b.key] = b.describe;
  criteria[NONE] = "Unclear from the title alone, a blank new chat, or none of these";
  const keys = new Set(Object.keys(criteria).filter((k) => k !== NONE));

  const placed = new Map<string, string | null>();
  let via: SortResult["via"] = "words";
  if (jev) {
    try {
      for (let i = 0; i < tabs.length; i += BATCH) {
        const batch = tabs.slice(i, i + BATCH);
        const state = batch.map((t, n) => `#${n + 1} [${t.type ?? "tab"}] ${t.title.replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
        const questions = Object.fromEntries(batch.map((_, n) => [`tab_${n + 1}`, {
          type: "choice" as const,
          instructions: `Which group does open tab #${n + 1} belong to? Goals win over Product/Operations when the tab clearly serves the goal. Pick NONE when unsure.`,
          criteria,
        }]));
        const answers = await jev(state, questions);
        batch.forEach((t, n) => placed.set(t.id, pick(answers[`tab_${n + 1}`], keys)));
      }
      via = "jev";
    } catch {
      placed.clear();
    }
  }
  if (via === "words") for (const t of tabs) {
    const k = byWords(t, [...existing.map((g) => ({ id: g.id, title: g.name })), ...goals]);
    placed.set(t.id, k && (k in criteria) ? k : null);
  }

  const groups: SuggestedGroup[] = [
    ...existing.map((g) => ({ key: g.id, name: g.name, tabIds: [...g.tabIds] })),
    ...goals.map((g) => ({ key: g.id, name: cleanGoal(g.title), goal: g.scope ? g.scope.split(/[,.;]/)[0]!.trim() : "Focus goal", tabIds: [] as string[] })),
    ...BUCKETS.filter((b) => b.key in criteria).map((b) => ({ key: b.key, name: b.name, tabIds: [] as string[] })),
  ];
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const unsure: string[] = [];
  for (const t of tabs) {
    const k = placed.get(t.id);
    const g = k ? byKey.get(k) : undefined;
    if (g) g.tabIds.push(t.id); else unsure.push(t.id);
  }
  return { groups, unsure, via };
}

export async function defaultTabSortJev(): Promise<JevFn | null> {
  try {
    const { resolveJevAuth, evaluateJevWithAuth } = await import("../../core/tools/jevAuth.js");
    if (!(await resolveJevAuth())) return null;
    return async (state, questions) => (await evaluateJevWithAuth({ state, questions, timeoutMs: 30_000 })).answers as Awaited<ReturnType<JevFn>>;
  } catch {
    return null;
  }
}
