/**
 * The tabs button at the start of the tab bar, and its menu: All tabs, your groups, New group.
 * Hovering the button opens the menu (like the rail peeks); clicking toggles it.
 * In a group the button also names it (dot + name) with an × back to All tabs, so the bar needs no separate group chip.
 */
import React, { useEffect, useRef } from "react";
import type { Tab } from "../../../types/tabs";
import { ALL, type TabGroup } from "../../../lib/tabGroups";
import { CloseIcon, Dot, PlusIcon, StackIcon, TargetIcon } from "./icons";

interface Props {
  groups: TabGroup[];
  view: string;
  allCount: number;
  hidden: Tab[];
  needs: (t: Tab) => boolean;
  open: boolean;
  pulse: boolean;
  onToggle: () => void;
  onOpen: (open: boolean) => void;
  onGo: (view: string) => void;
  onClear: () => void;
  onNew: () => void;
}

const OPEN_DELAY = 120;
const CLOSE_DELAY = 250;

export function GroupMenu({ groups, view, allCount, hidden, needs, open, pulse, onToggle, onOpen, onGo, onClear, onNew }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const hover = (next: boolean) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => onOpen(next), next ? OPEN_DELAY : CLOSE_DELAY);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) onOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open, onOpen]);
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
    <div ref={ref} className={`tg-anchor${current ? " is-in" : ""}`} onMouseEnter={() => hover(true)} onMouseLeave={() => hover(false)}>
      <button
        className={`tg-pill${open ? " is-on" : ""}${pulse ? " is-gulp" : ""}`}
        onClick={() => { window.clearTimeout(timer.current); onToggle(); }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={current ? `Tabs: ${current.name}` : "Tabs: All tabs"}
        title="Tabs and groups"
      >
        <span className="tg-pill__ic"><StackIcon /></span>
        {current ? <><Dot color={current.color} /><b>{current.name}</b></> : null}
        {hiddenNeeds.length ? <i className="tg-warn" aria-label="A hidden tab needs you" /> : null}
      </button>
      {current ? (
        <button className="tg-clear" onClick={onClear} aria-label="Show all tabs" title="Show all tabs"><CloseIcon /></button>
      ) : null}
      {open ? (
        <>
          <div className="tg-menu" role="menu">
            {row(ALL, <span className="tg-row__ic"><StackIcon /></span>, "All tabs", null, allCount, "0")}
            {groups.length ? <hr /> : null}
            {groups.map((g, i) =>
              row(g.id, <Dot color={g.color} />, g.name, g.goal ? <><TargetIcon />{g.goal}</> : null, g.tabIds.length, i < 9 ? String(i + 1) : ""),
            )}
            <hr />
            <button className="tg-row tg-row--act" onClick={onNew}><PlusIcon /><span className="tg-row__nm"><b>New group</b></span></button>
          </div>
        </>
      ) : null}
    </div>
  );
}
