/**
 * New group: a name and, optionally, tabs. The tab you're on is pre-picked and listed first.
 * Under the name, Pen suggests groups that fit your ungrouped tabs; picking one fills the name and its tabs.
 */
import { useEffect, useRef, useState } from "react";
import type { Tab } from "../../../types/tabs";
import type { DraftGroup } from "./sortDraft";
import { SparkIcon } from "./icons";
import { TabGlyph } from "../Tab";

export function NewGroupSheet({ tabs, activeId, ideas, onFill, onCreate, onClose }: {
  tabs: Tab[]; activeId: string | null;
  /** Pen's suggested groups; null while loading, [] when there are none. */
  ideas: DraftGroup[] | null;
  /** Picking an idea asks Pen (Jev) which of your tabs belong in it. Optional: without it the idea's own tabs are used. */
  onFill?: (g: DraftGroup) => Promise<string[]>;
  onCreate: (name: string, tabIds: string[]) => void; onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>(activeId ? [activeId] : []);
  const [idea, setIdea] = useState("");
  const [filling, setFilling] = useState(false);
  const ask = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  // Tabs a suggestion (or Pen's match) picked sit on top, in the order they were picked. Ticking a row by hand
  // doesn't move it, so the list never jumps under the pointer.
  const [top, setTop] = useState<string[]>(picked);
  const listRef = useRef<HTMLDivElement>(null);
  const pin = (ids: string[]) => { setTop(ids); listRef.current?.scrollTo?.({ top: 0 }); };
  const onTop = new Set(top);
  const list = [...top.map((id) => tabs.find((t) => t.id === id)).filter((t): t is Tab => !!t), ...tabs.filter((t) => !onTop.has(t.id))];
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const create = () => onCreate(name, picked);
  const use = (g: DraftGroup) => {
    if (idea === g.key) { ask.current++; setFilling(false); setIdea(""); setName(""); const back = activeId ? [activeId] : []; setPicked(back); pin(back); return; }
    setIdea(g.key);
    setName(g.name);
    const seeds = g.tabIds.filter((id) => tabs.some((t) => t.id === id));
    setPicked(seeds);
    pin(seeds);
    if (!onFill) return;
    const n = ++ask.current;
    setFilling(true);
    onFill(g)
      .then((ids) => {
        if (ask.current !== n) return;
        const got = ids.filter((id) => tabs.some((t) => t.id === id));
        setPicked(got);
        pin(got);
      })
      .catch(() => undefined)
      .finally(() => { if (ask.current === n) setFilling(false); });
  };

  return (
    <>
      <div className="tg-veil" onClick={onClose} />
      <div className="tg-sheet" role="dialog" aria-label="New group" onKeyDown={(e) => e.key === "Escape" && onClose()}>
        <h3>New group</h3>
        <input ref={input} className="tg-input" placeholder="Name it" value={name} autoComplete="off"
          onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
        {ideas === null ? (
          <p className="tg-sugg tg-sugg--wait"><SparkIcon /> Pen is looking for groups in your tabs…</p>
        ) : ideas.length ? (
          <div className="tg-sugg" aria-label="Suggested groups">
            <span>Suggested</span>
            {ideas.map((g) => (
              <button key={g.key} className={`tg-chip${idea === g.key ? " is-on" : ""}`} onClick={() => use(g)} title={g.why}>
                <SparkIcon /> {g.name} <em>{g.tabIds.length}</em>
              </button>
            ))}
          </div>
        ) : null}
        {ideas?.find((g) => g.key === idea)?.why ? <p className="tg-why"><SparkIcon /> {ideas.find((g) => g.key === idea)!.why}</p> : null}
        <h4>Bring tabs <small>{filling ? "Pen is matching your tabs…" : picked.length ? `${picked.length} picked` : "or start empty"}</small></h4>
        <div className="tg-list" ref={listRef}>
          {list.map((t) => (
            <button key={t.id} className={`tg-pickrow${picked.includes(t.id) ? " is-on" : ""}`} onClick={() => toggle(t.id)}>
              <i className="tg-check" /><span className="tg-pickrow__ic"><TabGlyph tab={t} /></span><span className="tg-pickrow__t">{t.title}</span>
            </button>
          ))}
        </div>
        <footer>
          <button className="tg-ghost" onClick={onClose}>Cancel</button>
          <button className="tg-primary" onClick={create}>Create group</button>
        </footer>
      </div>
    </>
  );
}
