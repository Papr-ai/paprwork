/**
 * Tab groups in the tab bar: the group button, its menu, the two sheets, the one-time nudge,
 * ⌃⌘0–9, and which tabs the bar shows. TabBar renders `control` before its tabs and `layers` after.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Tab } from "../../../types/tabs";
import { useTabStore } from "../../../stores/tabStore";
import { initTabGroups, useTabGroupStore } from "../../../stores/tabGroupStore";
import { ALL, displayedTabs, groupOf, hiddenTabs, type TabGroup } from "../../../lib/tabGroups";
import { useTabActivity } from "../../Chat/chatActivity";
import { getGatewayHttpBase } from "../../../utils/gatewayHttpBase";
import { GroupMenu } from "./GroupMenu";
import { NewGroupSheet } from "./NewGroupSheet";
import { SortOverview } from "./SortOverview";
import { SortNudge } from "./SortNudge";
import { fromDraft, toDraft, type Draft } from "./sortDraft";
import "./TabGroups.css";
import "./SortOverview.css";

/** Pen offers to sort once you have this many tabs and no groups. */
export const NUDGE_AT = 12;

async function fetchSuggestion(tabs: Tab[], mine: TabGroup[]): Promise<Draft> {
  const res = await fetch(`${getGatewayHttpBase()}/api/tab-groups/suggest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tabs: tabs.map((t) => ({ id: t.id, title: t.title, type: t.type })),
      groups: mine.map((g) => ({ id: g.id, name: g.name, tabIds: g.tabIds })),
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return toDraft(await res.json(), mine);
}

export function useTabGroupsUi(visible: Tab[]) {
  const s = useTabGroupStore();
  const activeTabId = useTabStore((x) => x.activeTabId);
  const activityOf = useTabActivity();
  const [menu, setMenu] = useState(false);
  const [sheet, setSheet] = useState<"" | "sort" | "new">("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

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
  const openSort = useCallback(() => {
    setMenu(false);
    setSheet("sort");
    setDraft(null);
    setFailed(false);
    setLoading(true);
    fetchSuggestion(useTabStore.getState().getVisibleTabs(), useTabGroupStore.getState().groups)
      .then(setDraft)
      // Say so instead of quietly showing every tab as "Not sure".
      .catch(() => { setFailed(true); setDraft({ groups: [], unsure: useTabStore.getState().getVisibleTabs().map((t) => t.id) }); })
      .finally(() => setLoading(false));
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
    <GroupMenu groups={s.groups} view={s.view} shownCount={shown.length} allCount={visible.length} hidden={hidden} needs={needs}
      open={menu} pulse={s.pulse} onToggle={() => setMenu((m) => !m)} onGo={go}
      onNew={() => { setMenu(false); setSheet("new"); }} onSort={openSort} />
  );

  const layers = (
    <>
      {!s.groups.length && !s.nudgeDismissed && s.loaded && visible.length >= NUDGE_AT && !sheet ? (
        <SortNudge count={visible.length} onSort={openSort} onLater={s.dismissNudge} />
      ) : null}
      {sheet === "new" ? (
        <NewGroupSheet tabs={shown} activeId={activeTabId} onClose={() => setSheet("")}
          onCreate={(name, picked) => { setSheet(""); const id = s.createGroup(name, picked); go(id); }} />
      ) : null}
      {sheet === "sort" ? (
        <SortOverview tabs={visible} initial={draft} loading={loading} failed={failed} onRetry={openSort} onClose={() => setSheet("")}
          onUse={(d) => { setSheet(""); s.replaceGroups(fromDraft(d, s.groups)); }} />
      ) : null}
    </>
  );

  /** Per-tab extras for <Tab>: group color line in All tabs, fold/unfold classes, × label. */
  const tabExtras = (t: Tab, i: number) => {
    const g = current ? undefined : groupOf(s.groups, t.id);
    const prev = rendered[i - 1];
    const first = !!g && i > 0 && groupOf(s.groups, prev?.id ?? "")?.id !== g.id;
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
