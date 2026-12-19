/**
 * Tab groups — pure rules, no React. A tab is in one group at most (like Safari).
 * view "all" shows every tab, clustered by group; a group id shows only that group's tabs.
 */
import type { Tab } from "../types/tabs";

export interface TabGroup {
  id: string;
  name: string;
  color: string;
  /** Set when the group came from a Focus goal; shown under its name. */
  goal?: string;
  tabIds: string[];
}

export const ALL = "all";
export const GROUP_COLORS = ["#0161E0", "#7C5CFF", "#E0457B", "#0CA678", "#E8A33D", "#0CCDFF", "#8E8E93"];

export const groupOf = (groups: TabGroup[], tabId: string): TabGroup | undefined =>
  groups.find((g) => g.tabIds.includes(tabId));

export const nextColor = (groups: TabGroup[]): string => {
  const used = new Set(groups.map((g) => g.color));
  return GROUP_COLORS.find((c) => !used.has(c)) ?? GROUP_COLORS[groups.length % GROUP_COLORS.length];
};

/** What the tab bar shows for a view. All tabs: groups clustered in group order, then the rest. */
export function displayedTabs(tabs: Tab[], groups: TabGroup[], view: string): Tab[] {
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const g = groups.find((x) => x.id === view);
  if (g) return g.tabIds.flatMap((id) => byId.get(id) ?? []);
  if (!groups.some((x) => x.tabIds.length)) return tabs;
  const order = groups.flatMap((x) => x.tabIds).filter((id) => byId.has(id));
  const inGroup = new Set(order);
  return [...order.map((id) => byId.get(id)!), ...tabs.filter((t) => !inGroup.has(t.id))];
}

export function hiddenTabs(tabs: Tab[], groups: TabGroup[], view: string): Tab[] {
  const shown = new Set(displayedTabs(tabs, groups, view).map((t) => t.id));
  return tabs.filter((t) => !shown.has(t.id));
}

/** Move tabs into one group (null = out of every group). Keeps one group per tab. */
export function assignTabs(groups: TabGroup[], tabIds: string[], groupId: string | null): TabGroup[] {
  const moving = new Set(tabIds);
  return groups.map((g) => {
    const kept = g.tabIds.filter((id) => !moving.has(id));
    return g.id === groupId ? { ...g, tabIds: [...kept, ...tabIds] } : kept.length === g.tabIds.length ? g : { ...g, tabIds: kept };
  });
}

/** Drop tabs that were closed. */
export function pruneGroups(groups: TabGroup[], live: Set<string>): TabGroup[] {
  let changed = false;
  const out = groups.map((g) => {
    const kept = g.tabIds.filter((id) => live.has(id));
    if (kept.length === g.tabIds.length) return g;
    changed = true;
    return { ...g, tabIds: kept };
  });
  return changed ? out : groups;
}

/** A chat's temporary tab id became its real id: keep it in its group. */
export function renameTabId(groups: TabGroup[], from: string, to: string): TabGroup[] {
  return groups.map((g) => (g.tabIds.includes(from) ? { ...g, tabIds: g.tabIds.map((id) => (id === from ? to : id)) } : g));
}

/** The big letter on a tile: first letter or digit of the title. */
export const monogram = (title: string): string => (title.match(/[\p{L}\p{N}]/u)?.[0] ?? "·").toUpperCase();
