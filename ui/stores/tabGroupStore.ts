/**
 * Tab groups state. Saved per workspace on this device (localStorage), loaded once the saved
 * tab bar is in (papr-sqlite-loaded), so restoring tabs never counts as "new tabs".
 */
import { create } from "zustand";
import type { Tab } from "../types/tabs";
import { useTabStore } from "./tabStore";
import { getActiveWorkspaceUiCacheKey } from "../lib/workspaceUiCache";
import { ALL, assignTabs, displayedTabs, nextColor, pruneGroups, renameTabId, type TabGroup } from "../lib/tabGroups";

interface Saved { groups: TabGroup[]; view: string; nudgeDismissed: boolean }

interface TabGroupState extends Saved {
  loaded: boolean;
  /** Tabs folding into the group button / unfolding out of it. */
  out: string[];
  inc: string[];
  pulse: boolean;
  known: string[];
  goTo: (view: string, tabs: Tab[]) => Promise<void>;
  createGroup: (name: string, tabIds: string[], goal?: string) => string;
  replaceGroups: (groups: TabGroup[]) => void;
  removeFromGroup: (tabId: string) => void;
  /** Zoom out rearranges groups directly (move between groups, reorder inside one). */
  setGroups: (groups: TabGroup[]) => void;
  dismissNudge: () => void;
  syncTabs: (ids: string[]) => void;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const storageKey = () => `papr-tab-groups:${getActiveWorkspaceUiCacheKey() ?? "local"}`;

function readSaved(): Saved | null {
  try {
    const raw = localStorage.getItem(storageKey());
    const v = raw ? (JSON.parse(raw) as Partial<Saved>) : null;
    if (!v || !Array.isArray(v.groups)) return null;
    return { groups: v.groups, view: typeof v.view === "string" ? v.view : ALL, nudgeDismissed: !!v.nudgeDismissed };
  } catch {
    return null;
  }
}

export const useTabGroupStore = create<TabGroupState>()((set, get) => ({
  groups: [],
  view: ALL,
  nudgeDismissed: false,
  loaded: false,
  out: [],
  inc: [],
  pulse: false,
  known: [],

  goTo: async (view, tabs) => {
    const s = get();
    const target = view === ALL || s.groups.some((g) => g.id === view) ? view : ALL;
    if (target === s.view) return;
    const now = displayedTabs(tabs, s.groups, s.view).map((t) => t.id);
    const next = displayedTabs(tabs, s.groups, target).map((t) => t.id);
    const out = reduced() ? [] : now.filter((id) => !next.includes(id));
    if (out.length) {
      set({ out });
      await wait(380);
    }
    set({ out: [], view: target, pulse: true, inc: reduced() ? [] : next.filter((id) => !now.includes(id)) });
    const { activeTabId, switchToTab } = useTabStore.getState();
    if (next.length && (!activeTabId || !next.includes(activeTabId))) switchToTab(next[0]);
    await wait(700);
    set({ inc: [], pulse: false });
  },

  createGroup: (name, tabIds, goal) => {
    const id = `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const groups = get().groups;
    const group: TabGroup = { id, name: name.trim() || "New group", color: nextColor(groups), tabIds: [], ...(goal ? { goal } : {}) };
    set({ groups: assignTabs([...groups, group], tabIds, id) });
    return id;
  },

  replaceGroups: (groups) => set({ groups, view: ALL, nudgeDismissed: true }),

  removeFromGroup: (tabId) => set({ groups: assignTabs(get().groups, [tabId], null) }),

  setGroups: (groups) => set({ groups }),

  dismissNudge: () => set({ nudgeDismissed: true }),

  /** Called with the tab bar's ids on every change: drop closed tabs; new tabs join the group you're in. */
  syncTabs: (ids) => {
    const s = get();
    if (!s.loaded) return;
    const live = new Set(ids);
    let groups = pruneGroups(s.groups, live);
    if (s.known.length) {
      const known = new Set(s.known);
      const fresh = ids.filter((id) => !known.has(id));
      if (fresh.length && s.view !== ALL && groups.some((g) => g.id === s.view)) groups = assignTabs(groups, fresh, s.view);
    }
    set({ groups, known: ids });
  },
}));

let wired = false;
/** Load saved groups once the tab bar is restored, then save on change. Idempotent. */
export function initTabGroups(): void {
  if (wired || typeof window === "undefined") return;
  wired = true;
  const load = () => {
    const saved = readSaved();
    const ids = useTabStore.getState().getVisibleTabs().map((t) => t.id);
    useTabGroupStore.setState({ ...saved, loaded: true, known: ids });
    useTabGroupStore.getState().syncTabs(ids);
  };
  if ((window as { __paprSqliteLoaded?: boolean }).__paprSqliteLoaded) load();
  else window.addEventListener("papr-sqlite-loaded", load, { once: true });
  window.addEventListener("papr-tab-id-changed", (e) => {
    const { from, to } = (e as CustomEvent<{ from: string; to: string }>).detail ?? {};
    if (!from || !to) return;
    const s = useTabGroupStore.getState();
    useTabGroupStore.setState({ groups: renameTabId(s.groups, from, to), known: s.known.map((id) => (id === from ? to : id)) });
  });
  useTabGroupStore.subscribe((s, prev) => {
    if (!s.loaded || (s.groups === prev.groups && s.view === prev.view && s.nudgeDismissed === prev.nudgeDismissed)) return;
    try {
      localStorage.setItem(storageKey(), JSON.stringify({ groups: s.groups, view: s.view, nudgeDismissed: s.nudgeDismissed }));
    } catch {
      /* storage full / private mode */
    }
  });
}
