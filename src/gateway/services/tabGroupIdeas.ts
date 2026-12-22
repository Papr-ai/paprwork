/**
 * New group ideas: Pen reads the titles of your ungrouped tabs and proposes groups at the level of a
 * project or workstream ("Scout app", "Security incident response", "Team Data 680"), never a broad
 * category ("Product", "Marketing", "Operations"). Each idea has a short reason. Without a model,
 * tabs that share a distinctive phrase in their titles are grouped under that phrase.
 * When the person picks an idea, Jev decides which of their open tabs belong in it (fillGroup).
 */
import type { JevFn } from "./focusAttribution.js";
export interface IdeaTab { id: string; title: string; type?: string }
export interface GroupIdea { key: string; name: string; why: string; tabIds: string[] }
export type TextFn = (system: string, user: string) => Promise<string | null>;

const MAX_TABS = 120;
const MAX_IDEAS = 4;
/** Department-level names: too broad to be a useful group. */
const GENERIC = new Set(["product", "products", "marketing", "sales", "engineering", "operations", "ops", "finance", "legal", "hr",
  "design", "admin", "misc", "miscellaneous", "other", "general", "work", "research", "development", "dev", "chats", "apps", "docs",
  "documents", "business", "company", "team", "personal", "projects", "tasks", "ideas", "notes"]);
const STOP = new Set(["the", "and", "for", "with", "from", "your", "new", "chat", "to", "of", "in", "on", "a", "an", "my", "is", "at",
  "by", "vs", "or", "how", "what", "why", "about", "papr", "app", "status", "update", "review", "draft", "fix", "test", "setup", "issue", "issues"]);

export const isGeneric = (name: string) => GENERIC.has(name.trim().toLowerCase());

const toks = (s: string) => s.toLowerCase().split(/[^a-z0-9#_]+/).filter(Boolean);
/** The phrase as it's written in the first matching title ("MCP", "Team Data"), not lowercased. */
const asWritten = (k: string, titles: string[]) => {
  const re = new RegExp(k.split(" ").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^a-z0-9#_]+"), "i");
  for (const t of titles) { const m = t.match(re); if (m) return m[0].replace(/\b[a-z]/g, (c) => c.toUpperCase()); }
  return k;
};

/** Fallback: group tabs that share a distinctive word or two-word phrase; prefer the more specific phrase. */
export function ideasByTitles(tabs: IdeaTab[]): GroupIdea[] {
  const by = new Map<string, Set<string>>();
  const add = (k: string, id: string) => { if (!by.has(k)) by.set(k, new Set()); by.get(k)!.add(id); };
  for (const t of tabs) {
    const w = toks(t.title);
    const seen = new Set<string>();
    w.forEach((x, i) => {
      if (x.length > 2 && !STOP.has(x) && !/^\d+$/.test(x)) seen.add(x);
      const y = w[i + 1];
      if (y && !(STOP.has(x) && STOP.has(y)) && !STOP.has(y) && !STOP.has(x)) seen.add(`${x} ${y}`);
    });
    seen.forEach((k) => add(k, t.id));
  }
  const cands = [...by.entries()].filter(([k, s]) => s.size >= 2 && s.size < Math.max(3, tabs.length * 0.6) && !isGeneric(k))
    .sort((a, b) => (b[0].includes(" ") ? 1 : 0) - (a[0].includes(" ") ? 1 : 0) || b[1].size - a[1].size);
  const used = new Set<string>();
  const out: GroupIdea[] = [];
  for (const [k, s] of cands) {
    const ids = [...s].filter((id) => !used.has(id));
    if (ids.length < 2) continue;
    ids.forEach((id) => used.add(id));
    out.push({ key: `idea-${k.replace(/\s+/g, "-")}`, name: asWritten(k, ids.map((id) => tabs.find((t) => t.id === id)!.title)), why: `${ids.length} tabs mention “${k}”`, tabIds: ids });
    if (out.length >= MAX_IDEAS) break;
  }
  return out;
}

const SYSTEM = `You group someone's open workspace tabs (chats, apps, documents) into groups they would actually work in.
Each group must be ONE specific project, workstream, incident, customer, deal or feature, named the way a teammate would say it
(e.g. "Scout app", "Security incident response", "Team Data 680", "Pre-seed raise", "Node 26 upgrade").
Never use broad categories like Product, Marketing, Engineering, Operations, Finance, Research, Misc.
A group needs at least 2 tabs that clearly belong to the same project. Leave out tabs that don't fit; don't force them.
At most ${MAX_IDEAS} groups. Names: 1-4 words. "why": one short plain sentence naming what the tabs share.
Reply with JSON only: {"groups":[{"name":"...","why":"...","tabs":[1,2]}]} using the tab numbers given.`;

function parse(raw: string | null, tabs: IdeaTab[]): GroupIdea[] | null {
  if (!raw) return null;
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j: { groups?: Array<{ name?: unknown; why?: unknown; tabs?: unknown }> };
  try { j = JSON.parse(m[0]); } catch { return null; }
  if (!Array.isArray(j.groups)) return null;
  const used = new Set<string>();
  const out: GroupIdea[] = [];
  for (const g of j.groups) {
    const name = typeof g.name === "string" ? g.name.trim().slice(0, 40) : "";
    if (!name || isGeneric(name) || !Array.isArray(g.tabs)) continue;
    const ids = g.tabs.map((n) => tabs[Number(n) - 1]?.id).filter((id): id is string => !!id && !used.has(id));
    if (ids.length < 2) continue;
    ids.forEach((id) => used.add(id));
    out.push({ key: `idea-${out.length}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name,
      why: typeof g.why === "string" ? g.why.trim().slice(0, 140) : "", tabIds: ids });
    if (out.length >= MAX_IDEAS) break;
  }
  return out;
}

export async function suggestGroupIdeas(tabsIn: IdeaTab[], text: TextFn | null): Promise<{ groups: GroupIdea[]; via: "model" | "titles" }> {
  const tabs = tabsIn.filter((t) => t && typeof t.id === "string" && typeof t.title === "string" && t.title.trim()).slice(0, MAX_TABS);
  if (tabs.length < 2) return { groups: [], via: "titles" };
  if (text) {
    const list = tabs.map((t, i) => `${i + 1}. [${t.type ?? "tab"}] ${t.title.replace(/\s+/g, " ").slice(0, 120)}`).join("\n");
    const got = parse(await text(SYSTEM, `Open tabs:\n${list}`).catch(() => null), tabs);
    if (got) return { groups: got, via: "model" };
  }
  return { groups: ideasByTitles(tabs), via: "titles" };
}

export async function defaultIdeasText(): Promise<TextFn> {
  const { generateSimpleText } = await import("../utils/simpleTextGeneration.js");
  return (system, user) => generateSimpleText(system, user, 600, "[TabGroupIdeas]");
}

/** Jev must be at least this sure a tab belongs before it is ticked. */
export const FILL_ACCEPT = 0.6;
const FILL_BATCH = 20;

/**
 * The person picked a suggested group: Jev reads every open tab title and picks which of the suggested groups
 * (or none) each tab belongs to. Giving Jev all the suggestions to choose between, plus "none", is what keeps it
 * precise: asked "is this tab part of X?" on its own, it says yes to almost anything nearby.
 * A tab is ticked when Jev picks this group at >= FILL_ACCEPT. The model's own picks (seeds) stay ticked unless
 * Jev confidently puts them in another group or none. Without Jev (or if it fails) the seeds are returned.
 */
export async function fillGroup(
  group: { name: string; why?: string; seeds?: string[] },
  tabsIn: IdeaTab[],
  jev: JevFn | null,
  others: Array<{ name: string; why?: string }> = [],
): Promise<{ tabIds: string[]; via: "jev" | "seeds" }> {
  const tabs = tabsIn.filter((t) => t && typeof t.id === "string" && typeof t.title === "string").slice(0, MAX_TABS);
  const seeds = (group.seeds ?? []).filter((id) => tabs.some((t) => t.id === id));
  if (!jev || !tabs.length) return { tabIds: seeds, via: "seeds" };
  const describe = (g: { name: string; why?: string }) => `${g.name}${g.why ? `: ${g.why}` : ""}`;
  const criteria: Record<string, string> = { PICKED: describe(group) };
  others.filter((o) => o && typeof o.name === "string" && o.name.trim() && o.name !== group.name).slice(0, 6)
    .forEach((o, i) => { criteria[`OTHER_${i + 1}`] = describe(o); });
  criteria.NONE = "None of these: a different topic, a test or scratch chat, or unclear from the title";
  const picked: string[] = [];
  try {
    for (let i = 0; i < tabs.length; i += FILL_BATCH) {
      const batch = tabs.slice(i, i + FILL_BATCH);
      const state = "Open tabs:\n" + batch.map((t, n) => `#${n + 1} [${t.type ?? "tab"}] ${t.title.replace(/\s+/g, " ").slice(0, 200)}`).join("\n");
      const questions = Object.fromEntries(batch.map((_, n) => [`tab_${n + 1}`, {
        type: "choice" as const,
        instructions: `Which group does open tab #${n + 1} belong to? Pick NONE unless the title clearly names that project.`,
        criteria }]));
      const answers = await jev(state, questions);
      batch.forEach((t, n) => {
        const a = answers[`tab_${n + 1}`];
        const probs = a?.probabilities ?? (a?.choice ? { [a.choice]: a.confidence ?? 0 } : {});
        const pIn = probs.PICKED ?? 0;
        const elsewhere = Math.max(0, ...Object.entries(probs).filter(([k]) => k !== "PICKED").map(([, v]) => v ?? 0));
        if (pIn >= FILL_ACCEPT || (seeds.includes(t.id) && elsewhere < FILL_ACCEPT)) picked.push(t.id);
      });
    }
  } catch {
    return { tabIds: seeds, via: "seeds" };
  }
  return { tabIds: picked, via: "jev" };
}
