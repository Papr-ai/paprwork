/**
 * Tab groups in the tab bar: the tabs button, its menu, the New group sheet (with Pen's suggested groups),
 * ⌃⌘0–9, and which tabs the bar shows. TabBar renders `control` before its tabs and `layers` after.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Tab } from "../../../types/tabs";
import { useTabStore } from "../../../stores/tabStore";
import { initTabGroups, useTabGroupStore } from "../../../stores/tabGroupStore";
import { ALL, displayedTabs, groupOf, hiddenTabs } from "../../../lib/tabGroups";
import { useTabActivity } from "../../Chat/chatActivity";
import { getGatewayHttpBase } from "../../../utils/gatewayHttpBase";
import { GroupMenu } from "./GroupMenu";
import { NewGroupSheet } from "./NewGroupSheet";
import { toDraft, type Draft } from "./sortDraft";
import "./TabGroups.css";

async function fetchIdeas(tabs: Tab[]): Promise<Draft["groups"]> {
  const res = await fetch(`${getGatewayHttpBase()}/api/tab-groups/ideas`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tabs: tabs.map((t) => ({ id: t.id, title: t.title, type: t.type })) }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = (await res.json()) as { groups: Array<{ key: string; name: string; why?: string; tabIds: string[] }> };
  return toDraft({ groups: j.groups.map((g) => ({ key: g.key, name: g.name, tabIds: g.tabIds })), unsure: [] }).groups
    .map((g, i) => ({ ...g, why: j.groups[i]?.why }));
}

/** Jev picks which open tabs belong in the suggested group the person chose. */
async function fetchFill(g: { name: string; why?: string; tabIds: string[] }, tabs: Tab[], others: Array<{ name: string; why?: string }>): Promise<string[]> {
  const res = await fetch(`${getGatewayHttpBase()}/api/tab-groups/fill`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: g.name, why: g.why, seeds: g.tabIds, others: others.map((o) => ({ name: o.name, why: o.why })),
      tabs: tabs.map((t) => ({ id: t.id, title: t.title, type: t.type })) }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()) as { tabIds: string[] }).tabIds;
}

export function useTabGroupsUi(visible: Tab[]) {
  const s = useTabGroupStore();
  const activeTabId = useTabStore((x) => x.activeTabId);
  const activityOf = useTabActivity();
  const [menu, setMenu] = useState(false);
  const [sheet, setSheet] = useState<"" | "new">("");
  const [ideas, setIdeas] = useState<Draft["groups"] | null>(null);

  useEffect(() => initTabGroups(), []);
  const ids = visible.map((t) => t.id).join("|");
  useEffect(() => { s.syncTabs(visible.map((t) => t.id)); }, [ids]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => displayedTabs(visible, s.groups, s.view), [visible, s.groups, s.view]);
  const hidden = useMemo(() => hiddenTabs(visible, s.groups, s.view), [visible, s.groups, s.view]);
  const needs = useCallback((t: Tab) => activityOf(t.type, t.entityId) === "needs", [activityOf]);
  const current = s.groups.find((g) => g.id === s.view);
  // Rendered list: shown tabs plus the ones folding away (so they can animate out).
  const rendered = s.out.length ? displayedTabs(visible, s.groups, ALL).filter((t) => shown.includes(t) || s.out.includes(t.id)) : shown;

  const go = useCallback((v: string) => { setMenu(false); void useTabGroupStore.getState().goTo(v, useTabStore.getState().getVisibleTabs()); }, []);
  // New group: Pen proposes project-level groups (with a reason) for the tabs you haven't grouped yet.
  const openNew = useCallback(() => {
    setMenu(false);
    setSheet("new");
    setIdeas(null);
    const st = useTabGroupStore.getState();
    const loose = useTabStore.getState().getVisibleTabs().filter((t) => !groupOf(st.groups, t.id));
    if (loose.length < 2) { setIdeas([]); return; }
    fetchIdeas(loose).then(setIdeas).catch(() => setIdeas([]));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey && e.metaKey) || !/^Digit[0-9]$/.test(e.code)) return;
      const n = Number(e.code.slice(5));
      const id = n === 0 ? ALL : useTabGroupStore.getState().groups[n - 1]?.id;
      if (!id) return;
      e.preventDefault();
      go(id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go]);

  const control = (
    <GroupMenu groups={s.groups} view={s.view} allCount={visible.length} hidden={hidden} needs={needs}
      open={menu} pulse={s.pulse} onToggle={() => setMenu((m) => !m)} onOpen={setMenu} onGo={go} onClear={() => go(ALL)}
      onNew={openNew} />
  );

  const layers = sheet === "new" ? (
    <NewGroupSheet tabs={shown} activeId={activeTabId} ideas={ideas} onFill={(g) => fetchFill(g, shown, (ideas ?? []).filter((o) => o.key !== g.key))} onClose={() => setSheet("")}
      onCreate={(name, picked) => { setSheet(""); const id = s.createGroup(name, picked); go(id); }} />
  ) : null;

  /** Per-tab extras for <Tab>: a faded group color behind grouped tabs, fold/unfold classes, × label. */
  const tabExtras = (t: Tab, i: number) => {
    const g = current ?? groupOf(s.groups, t.id);
    const prev = rendered[i - 1];
    const first = !current && !!g && i > 0 && groupOf(s.groups, prev?.id ?? "")?.id !== g.id;
    const k = s.inc.indexOf(t.id);
    return {
      groupColor: g?.color,
      groupStart: first,
      folding: s.out.includes(t.id),
      unfoldIndex: k >= 0 ? k : undefined,
      closeLabel: current ? `Remove from ${current.name}` : undefined,
      onRemoveFromGroup: current ? () => s.removeFromGroup(t.id) : undefined,
    };
  };

  return { control, layers, rendered, tabExtras, inGroup: current };
}
