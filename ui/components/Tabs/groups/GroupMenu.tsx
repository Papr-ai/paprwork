/** The group button at the start of the tab bar, and its menu: All tabs, your groups, New group, Sort with Pen. */
import React from "react";
import type { Tab } from "../../../types/tabs";
import { ALL, type TabGroup } from "../../../lib/tabGroups";
import { ChevIcon, Dot, PlusIcon, SparkIcon, StackIcon, TargetIcon } from "./icons";

interface Props {
  groups: TabGroup[];
  view: string;
  shownCount: number;
  allCount: number;
  hidden: Tab[];
  needs: (t: Tab) => boolean;
  open: boolean;
  pulse: boolean;
  onToggle: () => void;
  onGo: (view: string) => void;
  onNew: () => void;
  onSort: () => void;
}

export function GroupMenu({ groups, view, shownCount, allCount, hidden, needs, open, pulse, onToggle, onGo, onNew, onSort }: Props) {
  const current = groups.find((g) => g.id === view);
  const hiddenNeeds = hidden.filter(needs);
  const needsIn = (id: string) =>
    id !== view && hiddenNeeds.some((t) => id === ALL || groups.find((g) => g.id === id)?.tabIds.includes(t.id));

  const row = (id: string, lead: React.ReactNode, name: string, sub: React.ReactNode, n: number, key: string) => (
    <button key={id} className={`tg-row${view === id ? " is-on" : ""}`} role="menuitem" onClick={() => onGo(id)}>
      {lead}
      <span className="tg-row__nm"><b>{name}</b>{sub ? <small>{sub}</small> : null}</span>
      {needsIn(id) ? <span className="tg-need">Needs you</span> : null}
      <em>{n}</em>
      {key ? <kbd>⌃⌘{key}</kbd> : null}
    </button>
  );

  return (
    <div className="tg-anchor">
      <button
        className={`tg-pill${open ? " is-on" : ""}${pulse ? " is-gulp" : ""}`}
        onClick={onToggle}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Tab groups"
      >
        {current ? <Dot color={current.color} /> : <span className="tg-pill__ic"><StackIcon /></span>}
        <b>{current ? current.name : "All tabs"}</b>
        <em>{shownCount}</em>
        {hiddenNeeds.length ? <i className="tg-warn" aria-label="A hidden tab needs you" /> : null}
        <span className="tg-pill__chev"><ChevIcon /></span>
      </button>
      {open ? (
        <>
          <div className="tg-scrim" onClick={onToggle} />
          <div className="tg-menu" role="menu">
            {row(ALL, <span className="tg-row__ic"><StackIcon /></span>, "All tabs", null, allCount, "0")}
            {groups.length ? <hr /> : null}
            {groups.map((g, i) =>
              row(g.id, <Dot color={g.color} />, g.name, g.goal ? <><TargetIcon />{g.goal}</> : null, g.tabIds.length, i < 9 ? String(i + 1) : ""),
            )}
            <hr />
            <button className="tg-row tg-row--act" onClick={onNew}><PlusIcon /><span className="tg-row__nm"><b>New group</b></span></button>
            <button className="tg-row tg-row--act" onClick={onSort}><SparkIcon /><span className="tg-row__nm"><b>{groups.length ? "Re-sort with Pen" : "Sort with Pen"}</b></span></button>
          </div>
        </>
      ) : null}
    </div>
  );
}
