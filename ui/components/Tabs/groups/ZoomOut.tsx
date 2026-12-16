/**
 * Zoom out — the tab bar, zoomed out. Pinch the bar, ⌘⇧\, or the grid button next to the group button:
 * every tab flies down out of the bar into a big tile, under the same groups as Tab groups.
 * Type to find, or filter by group. One drag, read by where you let go: the middle of a tile puts the two
 * side by side, an edge reorders, empty space in a group moves it there, pulling one half off a pair separates.
 * Click a tile (or Esc) and it shrinks back into its place in the bar.
 */
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTabStore } from "../../../stores/tabStore";
import { useTabGroupStore } from "../../../stores/tabGroupStore";
import type { Tab } from "../../../types/tabs";
import { ALL, groupOf, monogram } from "../../../lib/tabGroups";
import { OTHER, chipCounts, markParts, matchesQuery, placeInGroup, reorderIndices, spotAt, zoomSections, type Spot } from "../../../lib/tabZoom";
import { useTabActivity } from "../../Chat/chatActivity";
import { Dot, TargetIcon, kindIcon } from "./icons";
import "./ZoomOut.css";

const EASE = "cubic-bezier(.2,.9,.3,1)";
const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
type Aim = { id: string; spot: Spot | "section" } | null;

const Mark = ({ text, q }: { text: string; q: string }) => {
  const [a, b, c] = markParts(text, q);
  return <>{a}{b ? <mark>{b}</mark> : null}{c}</>;
};

export function ZoomOut({ onClose }: { onClose: () => void }) {
  const tabs = useTabStore((s) => s.tabs);
  const activeTabId = useTabStore((s) => s.activeTabId);
  const groups = useTabGroupStore((s) => s.groups);
  const view = useTabGroupStore((s) => s.view);
  const activityOf = useTabActivity();
  const [q, setQ] = useState("");
  // Zooming out of a group starts on that group; one click on All widens it.
  const [filter, setFilter] = useState(view === ALL ? "" : view);
  const [aim, setAim] = useState<Aim>(null);
  const [lifted, setLifted] = useState("");
  const [taught, setTaught] = useState(false);
  const drag = useRef<{ id: string; from: string }>({ id: "", from: "" });
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const before = useRef<{ rects: Map<string, DOMRect>; moved: string } | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const byId = useMemo(() => new Map(tabs.map((t) => [t.id, t])), [tabs]);
  const top = useMemo(() => tabs.filter((t) => t.displayMode !== "child"), [tabs]);
  const kidOf = (t: Tab) => t.childTabIds.map((id) => byId.get(id)).find((c): c is Tab => !!c);
  const hit = (t: Tab) => matchesQuery([t.title, kidOf(t)?.title ?? ""], q);
  const sections = zoomSections(top, groups, filter);
  const counts = chipCounts(top, groups);
  const store = () => useTabStore.getState();
  const gstore = () => useTabGroupStore.getState();

  const faces = () => {
    const m = new Map<string, DOMRect>();
    root.current?.querySelectorAll<HTMLElement>("[data-zid] .zo-face").forEach((f) => {
      const id = f.closest<HTMLElement>("[data-zid]")?.dataset.zid;
      if (id) m.set(id, f.getBoundingClientRect());
    });
    return m;
  };
  /** Snapshot before a change so every tile can glide from where it was (FLIP). */
  const remember = (moved: string, bornFrom?: string) => {
    const rects = faces();
    if (bornFrom && rects.get(bornFrom)) rects.set(moved, rects.get(bornFrom)!);
    before.current = { rects, moved };
  };
  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    if (!was || reduced()) return;
    faces().forEach((b, id) => {
      const a = was.rects.get(id);
      const el = root.current?.querySelector<HTMLElement>(`[data-zid="${CSS.escape(id)}"] .zo-face`);
      if (!a || !el || (a.left === b.left && a.top === b.top && id !== was.moved)) return;
      const pop = id === was.moved ? " scale(1.14)" : "";
      el.animate([{ transform: `translate(${a.left - b.left}px,${a.top - b.top}px)${pop}` }, { transform: "none" }],
        { duration: id === was.moved ? 560 : 380, easing: EASE });
    });
  });

  // Entrance: each tab flies down out of the bar and grows into its tile.
  useLayoutEffect(() => {
    input.current?.focus();
    if (reduced()) return;
    root.current?.querySelectorAll<HTMLElement>("[data-zid]").forEach((tile, i) => {
      const f = tile.querySelector<HTMLElement>(".zo-face");
      const src = document.querySelector(`.tab[data-tab-id="${CSS.escape(tile.dataset.zid ?? "")}"]`)?.getBoundingClientRect();
      if (!f) return;
      const delay = Math.min(i, 30) * 9;
      if (!src || !src.width) { f.animate([{ opacity: 0, transform: "scale(.6)" }, { opacity: 1, transform: "none" }], { duration: 420, delay, easing: EASE, fill: "backwards" }); return; }
      const b = f.getBoundingClientRect();
      const dx = src.left + src.width / 2 - (b.left + b.width / 2), dy = src.top + src.height / 2 - (b.top + b.height / 2);
      f.animate([{ transform: `translate(${dx}px,${dy}px) scale(${src.height / b.height})`, opacity: 0.5 }, { transform: "none", opacity: 1 }],
        { duration: 600, delay, easing: EASE, fill: "backwards" });
    });
  }, []);

  useEffect(() => {
    // Pinch out (ctrl+wheel up) closes, mirroring the pinch in that opened it.
    let acc = 0;
    let timer: number | undefined;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      acc += e.deltaY;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => (acc = 0), 250);
      if (acc < -24) closeRef.current();
    };
    const el = root.current;
    el?.addEventListener("wheel", onWheel, { passive: false });
    return () => { el?.removeEventListener("wheel", onWheel); window.clearTimeout(timer); };
  }, []);

  /** Zoom back in to one tab: switch to it (leaving a group it isn't in), then its tab grows out of the tile. */
  const open = (id: string) => {
    const f = root.current?.querySelector(`[data-zid="${CSS.escape(id)}"] .zo-face`)?.getBoundingClientRect();
    const s = gstore();
    const g = s.groups.find((x) => x.id === s.view);
    if (g && !g.tabIds.includes(id)) void s.goTo(ALL, store().getVisibleTabs());
    store().switchToTab(id);
    onClose();
    if (!f || reduced()) return;
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`.tab[data-tab-id="${CSS.escape(id)}"]`);
      if (!el) return;
      const b = el.getBoundingClientRect();
      el.animate([{ transform: `translate(${f.left - b.left}px,${f.top - b.top}px) scale(${f.height / b.height})`, opacity: 0.4 }, { transform: "none", opacity: 1 }], { duration: 480, easing: EASE });
    });
  };

  const learned = () => setTaught(true);
  /** Take a tab out of its pair so it can move on its own; it stays in its partner's group. */
  const freeChild = (kid: string, parent: string) => {
    store().promoteToStandalone(kid);
    const s = gstore();
    s.setGroups(placeInGroup(s.groups, kid, groupOf(s.groups, parent)?.id ?? null, parent, true));
    useTabGroupStore.setState({ known: [...useTabGroupStore.getState().known, kid] });
  };
  const separate = (parent: string) => {
    const kid = byId.get(parent)?.childTabIds[0];
    if (!kid) return;
    learned();
    remember(kid, parent);
    freeChild(kid, parent);
  };

  const onDrop = (targetId: string, spot: Spot | "section") => {
    const { id, from } = drag.current;
    drag.current = { id: "", from: "" };
    setAim(null);
    setLifted("");
    if (!id || id === targetId) return;
    learned();
    if (spot === "pair") {
      remember(targetId);
      if (from) store().promoteToStandalone(id);
      store().enableSplitView(id, targetId);
      return;
    }
    remember(id, from || undefined);
    if (from) freeChild(id, from);
    const s = gstore();
    if (spot === "section") {
      s.setGroups(placeInGroup(s.groups, id, targetId === OTHER ? null : targetId));
      return;
    }
    const after = spot === "after";
    const gid = groupOf(s.groups, targetId)?.id ?? null;
    s.setGroups(placeInGroup(s.groups, id, gid, targetId, after));
    const idx = reorderIndices(store().tabs, id, targetId, after);
    if (idx) store().moveTab(idx[0], idx[1]);
  };

  const dragStart = (e: React.DragEvent, id: string, from = "") => {
    e.stopPropagation();
    drag.current = { id, from };
    e.dataTransfer.setData("text/plain", id);
    e.dataTransfer.effectAllowed = "move";
    requestAnimationFrame(() => drag.current.id && setLifted(from || id));
  };
  const dragEnd = () => { drag.current = { id: "", from: "" }; setAim(null); setLifted(""); };
  const canPair = (target: Tab) => {
    const d = byId.get(drag.current.id);
    return !!d && !target.childTabIds.length && !d.childTabIds.length && target.id !== drag.current.from;
  };

  const tile = (t: Tab, color: string) => {
    const kid = kidOf(t);
    const a = aim?.id === t.id ? aim.spot : null;
    const cls = ["tg-tile", "zo-tile", kid && "is-pair", t.id === activeTabId && "is-cur", !hit(t) && "is-dim",
      activityOf(t.type, t.entityId) === "needs" && "is-needs", lifted === t.id && "is-drag",
      a === "pair" && "is-onto", a === "before" && "is-before", a === "after" && "is-after"].filter(Boolean).join(" ");
    return (
      <div key={t.id} data-zid={t.id} className={cls} style={{ "--c": color } as React.CSSProperties} role="button" tabIndex={0}
        title={kid ? `${t.title} | ${kid.title}` : t.title}
        onClick={() => open(t.id)} onKeyDown={(e) => e.key === "Enter" && open(t.id)}
        onDragOver={(e) => {
          if (!drag.current.id || drag.current.id === t.id) return;
          e.preventDefault();
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          const spot = spotAt(e.clientX - r.left, r.width, canPair(t));
          if (aim?.id !== t.id || aim.spot !== spot) setAim({ id: t.id, spot });
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          // Decide from where the pointer is now, not the last rendered hover: a quick flick must still pair.
          const r = e.currentTarget.getBoundingClientRect();
          onDrop(t.id, spotAt(e.clientX - r.left, r.width, canPair(t)));
        }}>
        <button type="button" className="zo-x" aria-label="Close tab" onClick={(e) => { e.stopPropagation(); store().closeTab(t.id); }}>×</button>
        {kid ? (
          <span className="tg-face zo-face zo-pair">
            <span className="zo-half" draggable onDragStart={(e) => dragStart(e, t.id)} onDragEnd={dragEnd}><b>{monogram(t.title)}</b></span>
            <span className="zo-half" draggable title="Pull off to separate" onDragStart={(e) => dragStart(e, kid.id, t.id)} onDragEnd={dragEnd}><b>{monogram(kid.title)}</b></span>
            <button type="button" className="zo-sep" aria-label="Separate" title="Separate" onClick={(e) => { e.stopPropagation(); separate(t.id); }}>
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M6 3.5v9M10 3.5v9M3.5 8H1.8M14.2 8h-1.7" /></svg>
            </button>
          </span>
        ) : (
          <span className="tg-face zo-face" draggable onDragStart={(e) => dragStart(e, t.id)} onDragEnd={dragEnd}>
            <b>{monogram(t.title)}</b><i>{kindIcon(t.type)}</i>
          </span>
        )}
        <span className="tg-cap zo-cap"><span className="zo-l"><Mark text={t.title} q={q} /></span>{kid ? <small><Mark text={kid.title} q={q} /></small> : null}</span>
      </div>
    );
  };

  const chips = groups.length ? (
    <nav className="zo-chips" aria-label="Filter by group">
      {[["", "All", ""], ...groups.map((g) => [g.id, g.name, g.color]), ...(counts[OTHER] ? [[OTHER, "Other", "#8E8E93"]] : [])].map(([id, name, color]) => (
        <button key={id || "all"} type="button" className={`zo-chip${filter === id ? " is-on" : ""}`} aria-pressed={filter === id}
          onClick={() => { remember(""); setFilter((f) => (f === id ? "" : id)); }}>
          {color ? <Dot color={color} /> : null}{name}<em>{counts[id] ?? 0}</em>
        </button>
      ))}
    </nav>
  ) : null;

  const visible = sections.filter((s) => !q || s.tabs.some(hit));
  const firstHit = () => visible.flatMap((s) => s.tabs).find(hit);

  return createPortal(
    <div ref={root} className={`zo${lifted ? " is-dragging" : ""}`} role="dialog" aria-modal="true" aria-label="All tabs"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        if (q) setQ(""); else onClose();
      }}
      onDragOver={(e) => { if (drag.current.from) { e.preventDefault(); if (aim) setAim(null); } }}
      onDrop={(e) => { if (drag.current.from) { e.preventDefault(); const { from } = drag.current; dragEnd(); separate(from); } }}>
      <header className="zo-head">
        <span />
        <label className="zo-search">
          <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L13.5 13.5" /></svg>
          <input ref={input} value={q} placeholder={`Search ${top.length} tabs`} autoComplete="off" aria-label="Search tabs"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { const t = firstHit(); if (t) open(t.id); } }} />
          {q ? null : <kbd>⌘⇧\</kbd>}
        </label>
        <button type="button" className="tg-primary zo-done" onClick={onClose}>Done</button>
      </header>
      {chips}
      <p className={`zo-hint${taught ? " is-gone" : ""}`}>Drop a tab on another to open them side by side. Pull one half off to separate. Drag between tabs to reorder.</p>
      <div className="zo-in">
        {visible.length ? visible.map((s) => (
          <section key={s.id} className={`zo-sec${aim?.id === `sec:${s.id}` ? " is-over" : ""}`}
            onDragOver={(e) => { if (!drag.current.id) return; e.preventDefault(); e.stopPropagation(); if (aim?.id !== `sec:${s.id}`) setAim({ id: `sec:${s.id}`, spot: "section" }); }}
            onDrop={(e) => { e.preventDefault(); e.stopPropagation(); onDrop(s.id, "section"); }}>
            <header><Dot color={s.color} /><b>{s.name}</b>{s.goal ? <small><TargetIcon />{s.goal}</small> : null}<em>{s.tabs.length}</em></header>
            <div className="tg-tiles zo-tiles">{s.tabs.map((t) => tile(t, s.color))}</div>
          </section>
        )) : <p className="zo-none">No tab called “{q}”.</p>}
      </div>
    </div>,
    document.body,
  );
}
