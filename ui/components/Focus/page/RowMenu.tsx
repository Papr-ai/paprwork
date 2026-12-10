/** "…" for a row: the actions past the one visible button (same look as a card's menu). */
import { useState } from "react";

export interface RowAct { label: string; sub?: string; on: () => void; disabled?: boolean }

export function RowMenu({ acts, label = "More" }: { acts: RowAct[]; label?: string }) {
  const [open, setOpen] = useState(false);
  if (!acts.length) return null;
  return (
    <div className="hmenu" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false); }}
      onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }}>
      <button type="button" className="hmenu-dots" aria-label={label} aria-expanded={open} onClick={(e) => { e.stopPropagation(); setOpen(!open); }}>&hellip;</button>
      {open ? (
        <div className="hmenu-pop" role="menu">
          {acts.map((a) => <button key={a.label} type="button" role="menuitem" disabled={a.disabled} onClick={(e) => { e.stopPropagation(); setOpen(false); a.on(); }}>{a.label}{a.sub ? <em>{a.sub}</em> : null}</button>)}
        </div>
      ) : null}
    </div>
  );
}
