/** Pen's suggested groups while you review them: pure moves, applied only on "Use these groups". */
import { GROUP_COLORS, type TabGroup } from "../../../lib/tabGroups";

export interface DraftGroup { key: string; name: string; color: string; goal?: string; why?: string; tabIds: string[] }
export interface Draft { groups: DraftGroup[]; unsure: string[] }

/** Server suggestion → draft with colors, Focus goals first (server order). */
export function toDraft(s: { groups: Array<{ key: string; name: string; goal?: string; tabIds: string[] }>; unsure: string[] }, mine: TabGroup[] = []): Draft {
  // Your groups keep their color; Pen's new ones take colors nobody uses yet.
  const own = new Map(mine.map((g) => [g.id, g]));
  const used = new Set(mine.map((g) => g.color));
  const free = GROUP_COLORS.filter((c) => !used.has(c));
  let n = 0;
  return {
    groups: s.groups.map((g) => ({ ...g, color: own.get(g.key)?.color ?? free[n++] ?? GROUP_COLORS[n % GROUP_COLORS.length] })),
    unsure: [...s.unsure],
  };
}

/** Move a tab to a group key, "" (Not sure), or null (a new group). Returns the new group's key when one was made. */
export function moveDraft(d: Draft, tabId: string, to: string | null): { draft: Draft; created?: string } {
  let groups = d.groups.map((g) => ({ ...g, tabIds: g.tabIds.filter((x) => x !== tabId) }));
  const unsure = d.unsure.filter((x) => x !== tabId);
  let created: string | undefined;
  let dest = to;
  if (dest === null) {
    created = `new-${Date.now().toString(36)}-${groups.length}`;
    const used = new Set(groups.map((g) => g.color));
    groups = [...groups, { key: created, name: "New group", color: GROUP_COLORS.find((c) => !used.has(c)) ?? GROUP_COLORS[groups.length % GROUP_COLORS.length], tabIds: [] }];
    dest = created;
  }
  if (dest) groups = groups.map((g) => (g.key === dest ? { ...g, tabIds: [...g.tabIds, tabId] } : g));
  else unsure.push(tabId);
  return { draft: { groups, unsure }, created };
}

/** Draft → saved groups (empty ones dropped; names trimmed). */
export function fromDraft(d: Draft, mine: TabGroup[] = []): TabGroup[] {
  const own = new Set(mine.map((g) => g.id));
  return d.groups
    // Your own groups survive even if empty; Pen's empty suggestions are dropped.
    .filter((g) => g.tabIds.length || own.has(g.key))
    .map((g, i) => ({ id: own.has(g.key) ? g.key : `g-${Date.now().toString(36)}-${i}`, name: g.name.trim() || "Untitled", color: g.color, tabIds: g.tabIds, ...(g.goal ? { goal: g.goal } : {}) }));
}
