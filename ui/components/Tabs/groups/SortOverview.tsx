/**
 * Pen's sort, shown once: a full-window overview like Safari's start page. Every tab is a big tile,
 * every group a drop zone. Drag a tile to another group, or tap it then tap a group (no mouse needed).
 * Drop on New group to start one; click a name to rename. Nothing applies until "Use these groups".
 */
import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Tab } from "../../../types/tabs";
import { monogram } from "../../../lib/tabGroups";
import { Dot, PlusIcon, SparkIcon, TargetIcon, kindIcon } from "./icons";
import { moveDraft, type Draft, type DraftGroup } from "./sortDraft";

const UNSURE = "";
const NEW = "+new";

export function SortOverview({ tabs, initial, loading, failed = false, onRetry, onUse, onClose }: {
  tabs: Tab[]; initial: Draft | null; loading: boolean; failed?: boolean; onRetry?: () => void; onUse: (d: Draft) => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(initial);
  const [pick, setPick] = useState("");
  const [drag, setDrag] = useState("");
  const [over, setOver] = useState<string | null>(null);
  const [focusName, setFocusName] = useState("");
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const scroller = useRef<HTMLDivElement>(null);
  const before = useRef<Map<string, DOMRect> | null>(null);
  const moved = useRef("");
  // The dragged id is known at once (a fast drop must land); the faded look waits a frame so the drag image stays solid.
  const dragId = useRef("");

  if (initial && !draft) setDraft(initial);

  /** FLIP: every tile glides from where it was; the moved one lands with a small pop. */
  useLayoutEffect(() => {
    const was = before.current;
    before.current = null;
    if (!was || !scroller.current || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    scroller.current.querySelectorAll<HTMLElement>(".tg-tile").forEach((el) => {
      const id = el.dataset.id ?? "", b = was.get(id);
      if (!b) return;
      const a = el.getBoundingClientRect(), dx = b.left - a.left, dy = b.top - a.top;
      if (!dx && !dy) return;
      const pop = id === moved.current ? " scale(1.12)" : "";
      el.animate([{ transform: `translate(${dx}px,${dy}px)${pop}` }, { transform: "none" }],
        { duration: id === moved.current ? 560 : 380, easing: "cubic-bezier(.2,.9,.3,1)" });
    });
  });
  useLayoutEffect(() => {
    if (!focusName) return;
    const el = scroller.current?.querySelector<HTMLInputElement>(`input[data-gid="${focusName}"]`);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    el?.select();
    setFocusName("");
  }, [focusName]);

  const sectionOf = (tabId: string) => draft?.groups.find((g) => g.tabIds.includes(tabId))?.key ?? UNSURE;
  const move = (id: string, to: string) => {
    if (!draft || !id) return;
    const snap = new Map<string, DOMRect>();
    scroller.current?.querySelectorAll<HTMLElement>(".tg-tile").forEach((el) => snap.set(el.dataset.id ?? "", el.getBoundingClientRect()));
    before.current = snap;
    moved.current = id;
    const { draft: next, created } = moveDraft(draft, id, to === NEW ? null : to);
    setDraft(next);
    setPick("");
    if (created) setFocusName(created);
  };

  const zone = (to: string) => ({
    "data-drop": to,
    onDragOver: (e: React.DragEvent) => { if (!dragId.current) return; e.preventDefault(); if (over !== to) setOver(to); },
    onDrop: (e: React.DragEvent) => {
      if (!dragId.current) return;
      e.preventDefault();
      const id = dragId.current;
      dragId.current = "";
      setDrag("");
      setOver(null);
      move(id, to);
    },
    onClick: pick ? (e: React.MouseEvent) => { if ((e.target as HTMLElement).closest(".tg-tile, input")) return; move(pick, to); } : undefined,
  });

  const tile = (id: string, color: string, home: string) => {
    const t = byId.get(id);
    if (!t) return null;
    return (
      <button key={id} data-id={id} className={`tg-tile${pick === id ? " is-lift" : ""}${drag === id ? " is-drag" : ""}`}
        style={{ "--c": color } as React.CSSProperties} draggable title={t.title}
        // With a tab picked, tapping any tile in another group moves it there (the group is the target, not the tile).
        onClick={(e) => {
          if (pick && pick !== id && home !== sectionOf(pick)) { e.stopPropagation(); move(pick, home); return; }
          setPick((p) => (p === id ? "" : id));
        }}
        onDragStart={(e) => {
          e.dataTransfer.setData("text/plain", id);
          e.dataTransfer.effectAllowed = "move";
          dragId.current = id;
          requestAnimationFrame(() => dragId.current && setDrag(id));
        }}
        onDragEnd={() => { dragId.current = ""; setDrag(""); setOver(null); }}>
        <span className="tg-face"><b>{monogram(t.title)}</b><i>{kindIcon(t.type)}</i></span>
        <span className="tg-cap">{t.title}</span>
      </button>
    );
  };

  const section = (g: DraftGroup | null) => {
    const id = g?.key ?? UNSURE;
    const ids = (g ? g.tabIds : draft?.unsure ?? []).filter((x) => byId.has(x));
    const color = g?.color ?? "#8E8E93";
    const live = !!pick || !!drag;
    return (
      <section key={id || "unsure"} className={`tg-sec${live ? " is-live" : ""}${over === id ? " is-over" : ""}`} {...zone(id)}>
        <header>
          {g ? (
            <>
              <Dot color={color} />
              <input className="tg-secname" data-gid={g.key} value={g.name} aria-label="Group name"
                size={Math.max(4, g.name.length)}
                onChange={(e) => setDraft((d) => d && { ...d, groups: d.groups.map((x) => (x.key === g.key ? { ...x, name: e.target.value } : x)) })} />
              {g.goal ? <small><TargetIcon />{g.goal}</small> : null}
            </>
          ) : (
            <><b className="tg-secname">Not sure</b><small>Drag each one to a group, or leave it out</small></>
          )}
          <em>{ids.length}</em>
        </header>
        <div className="tg-tiles">{ids.length ? ids.map((x) => tile(x, color, id)) : <p className="tg-none">Drop tabs here</p>}</div>
      </section>
    );
  };

  const groups = draft?.groups ?? [];
  const n = groups.reduce((a, g) => a + g.tabIds.length, 0);
  const pickedTitle = pick ? byId.get(pick)?.title : "";

  return createPortal(
    <div className={`tg-over${drag ? " is-dragging" : ""}`} role="dialog" aria-label="Pen's tab groups"
      onKeyDown={(e) => { if (e.key === "Escape") { if (pick) setPick(""); else onClose(); } }}>
      <div className="tg-over__in" ref={scroller}>
        <header className="tg-over__head">
          <span className="tg-spark"><SparkIcon /></span>
          <div>
            <h2>{loading || !draft ? "Pen is sorting your tabs…" : failed ? "Pen couldn't sort your tabs" : `Pen sorted ${n} tabs into ${groups.filter((g) => g.tabIds.length).length} groups`}</h2>
            <p>{pickedTitle ? <>Now tap the group <b>{pickedTitle}</b> belongs in.</>
              : failed ? <>Couldn't reach Pen just now. {onRetry ? <button className="tg-link" onClick={onRetry}>Try again</button> : null} or drop tabs on New group to sort them yourself.</>
              : "Your three Focus goals come first. Drag a tab to move it."}</p>
          </div>
        </header>
        {draft ? (
          <>
            {groups.map(section)}
            {draft.unsure.length ? section(null) : null}
            <section className={`tg-sec tg-newsec${pick || drag ? " is-live" : ""}${over === NEW ? " is-over" : ""}`} {...zone(NEW)}>
              <PlusIcon /><b>New group</b><small>Drop a tab here to start one</small>
            </section>
          </>
        ) : <div className="tg-loading"><i /><i /><i /></div>}
      </div>
      <footer className="tg-over__foot">
        <button className="tg-ghost" onClick={onClose}>Not now</button>
        <button className="tg-primary" disabled={!draft} onClick={() => draft && onUse(draft)}>Use these groups</button>
      </footer>
    </div>,
    document.body,
  );
}
