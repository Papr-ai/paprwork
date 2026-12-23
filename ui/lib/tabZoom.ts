/**
 * Zoom out (all tabs as tiles) — pure rules, no React.
 * One drag gesture is read by where you let go: middle of a tile = side by side, edge = reorder,
 * empty space in a group = move there. Sections follow Tab groups; tabs open beside another ride inside it.
 */
import type { Tab } from "../types/tabs";
import { assignTabs, type TabGroup } from "./tabGroups";

export const OTHER = "other";
export type Spot = "pair" | "before" | "after";

/** Where on a tile you are: the middle ~56% pairs, the edges reorder. */
export function spotAt(x: number, width: number, canPair: boolean): Spot {
  const f = width > 0 ? x / width : 0.5;
  if (canPair && f > 0.22 && f < 0.78) return "pair";
  return f < 0.5 ? "before" : "after";
}

export const matchesQuery = (titles: string[], q: string): boolean => {
  const s = q.trim().toLowerCase();
  return !s || titles.some((t) => t.toLowerCase().includes(s));
};

/** Split a title around the first match, for highlighting. */
export function markParts(title: string, q: string): [string, string, string] {
  const s = q.trim().toLowerCase();
  const i = s ? title.toLowerCase().indexOf(s) : -1;
  if (i < 0) return [title, "", ""];
  return [title.slice(0, i), title.slice(i, i + s.length), title.slice(i + s.length)];
}

export interface ZoomSection { id: string; name: string; color: string; goal?: string; tabs: Tab[] }

/** Groups first (in group order), then Other tabs. `filter` = "" for all, a group id, or OTHER. */
export function zoomSections(top: Tab[], groups: TabGroup[], filter: string): ZoomSection[] {
  const byId = new Map(top.map((t) => [t.id, t]));
  const inGroup = new Set<string>();
  const out: ZoomSection[] = [];
  for (const g of groups) {
    const tabs = g.tabIds.flatMap((id) => byId.get(id) ?? []);
    tabs.forEach((t) => inGroup.add(t.id));
    if ((!filter || filter === g.id) && tabs.length) out.push({ id: g.id, name: g.name, color: g.color, goal: g.goal, tabs });
  }
  const rest = top.filter((t) => !inGroup.has(t.id));
  if ((!filter || filter === OTHER) && rest.length) out.push({ id: OTHER, name: groups.length ? "Other tabs" : "All tabs", color: "#8E8E93", tabs: rest });
  return out;
}

/** Counts for the filter chips (tabs riding inside a pair don't count twice). */
export function chipCounts(top: Tab[], groups: TabGroup[]): Record<string, number> {
  const live = new Set(top.map((t) => t.id));
  const c: Record<string, number> = { "": top.length };
  let grouped = 0;
  for (const g of groups) { c[g.id] = g.tabIds.filter((id) => live.has(id)).length; grouped += c[g.id]; }
  c[OTHER] = top.length - grouped;
  return c;
}

/** Index math for moveTab (indices into the full tabs array), same as the tab strip. */
export function reorderIndices(all: Array<{ id: string }>, from: string, ref: string, after: boolean): [number, number] | null {
  const fromIndex = all.findIndex((t) => t.id === from);
  const to = all.findIndex((t) => t.id === ref);
  if (fromIndex < 0 || to < 0 || from === ref) return null;
  const toIndex = after ? (fromIndex < to ? to : to + 1) : fromIndex < to ? to - 1 : to;
  return fromIndex === toIndex ? null : [fromIndex, toIndex];
}

/** Put a tab into a group (null = no group), before/after `ref` when given, else at the end. */
export function placeInGroup(groups: TabGroup[], tabId: string, groupId: string | null, ref?: string, after = false): TabGroup[] {
  const next = assignTabs(groups, [tabId], groupId);
  if (!groupId || !ref) return next;
  return next.map((g) => {
    if (g.id !== groupId) return g;
    const ids = g.tabIds.filter((x) => x !== tabId);
    const i = ids.indexOf(ref);
    if (i < 0) return g;
    ids.splice(after ? i + 1 : i, 0, tabId);
    return { ...g, tabIds: ids };
  });
}
