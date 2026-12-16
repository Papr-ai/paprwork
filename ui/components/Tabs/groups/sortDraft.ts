/** Pen's suggested groups while you review them: pure moves, applied only on "Use these groups". */
import { GROUP_COLORS, type TabGroup } from "../../../lib/tabGroups";

export interface DraftGroup { key: string; name: string; color: string; goal?: string; tabIds: string[] }
export interface Draft { groups: DraftGroup[]; unsure: string[] }

/** Server suggestion → draft with colors, Focus goals first (server order). */
export function toDraft(s: { groups: Array<{ key: string; name: string; goal?: string; tabIds: string[] }>; unsure: string[] }): Draft {
  return {
    groups: s.groups.map((g, i) => ({ ...g, color: GROUP_COLORS[i % GROUP_COLORS.length] })),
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
export function fromDraft(d: Draft): TabGroup[] {
  return d.groups
    .filter((g) => g.tabIds.length)
    .map((g, i) => ({ id: `g-${Date.now().toString(36)}-${i}`, name: g.name.trim() || "Untitled", color: g.color, tabIds: g.tabIds, ...(g.goal ? { goal: g.goal } : {}) }));
}
