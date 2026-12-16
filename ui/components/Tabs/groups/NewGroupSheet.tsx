/** New group: a name and, optionally, tabs. The tab you're on is pre-picked and listed first. Any group, not only goals. */
import { useEffect, useRef, useState } from "react";
import type { Tab } from "../../../types/tabs";
import { kindIcon } from "./icons";

const IDEAS = ["Board prep", "Hiring", "Launch week"];

export function NewGroupSheet({ tabs, activeId, onCreate, onClose }: {
  tabs: Tab[]; activeId: string | null; onCreate: (name: string, tabIds: string[]) => void; onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string[]>(activeId ? [activeId] : []);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const first = useRef(new Set(picked)).current;
  const list = [...tabs.filter((t) => first.has(t.id)), ...tabs.filter((t) => !first.has(t.id))];
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const create = () => onCreate(name, picked);

  return (
    <>
      <div className="tg-veil" onClick={onClose} />
      <div className="tg-sheet" role="dialog" aria-label="New group" onKeyDown={(e) => e.key === "Escape" && onClose()}>
        <h3>New group</h3>
        <input ref={input} className="tg-input" placeholder="Name it" value={name} autoComplete="off"
          onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
        <div className="tg-ideas">{IDEAS.map((s) => <button key={s} className="tg-chip" onClick={() => setName(s)}>{s}</button>)}</div>
        <h4>Bring tabs <small>{picked.length ? `${picked.length} picked` : "or start empty"}</small></h4>
        <div className="tg-list">
          {list.map((t) => (
            <button key={t.id} className={`tg-pickrow${picked.includes(t.id) ? " is-on" : ""}`} onClick={() => toggle(t.id)}>
              <i className="tg-check" /><span className="tg-pickrow__ic">{kindIcon(t.type)}</span><span className="tg-pickrow__t">{t.title}</span>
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
