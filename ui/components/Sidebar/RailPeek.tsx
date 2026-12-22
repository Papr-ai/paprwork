/**
 * RailPeek — flyout body for Chats / Apps / Docs: Pinned (favorites) + the rest, one-line titles
 * (full title on hover), the shared chat status mark, and one "See all" action.
 * The ⋯ top-right organizes the list by date (default), group, or person.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { organizePeek, PEEK_SORTS, usePeekSort } from "./peekSort";
import { RailIcons } from "./railIcons";
import { ChatStatusMark } from "../Chat/ChatStatusMark";
import type { ChatActivity } from "../Chat/chatActivity";

export interface PeekRow {
  id: string;
  title: string;
  sub?: string;
  /** Chat status — same signal as the tab bar dots. */
  activity?: ChatActivity;
  /** Optional icon before the title (e.g. app icons in the mixed tab-bar history). */
  leading?: ReactNode;
  onOpen: () => void;
  /** Present for favorites — shows an unpin control on hover. */
  onRemove?: () => void;
  /** For "Organize by": last activity (ISO), the tab group it's in, and the people on it. */
  at?: string;
  group?: { name: string; color: string };
  people?: string[];
}

export interface PeekGroup {
  title: string;
  pinned?: boolean;
  /** Group color, shown as a dot before the heading when organized by group. */
  color?: string;
  rows: PeekRow[];
}

interface RailPeekProps {
  title: string;
  groups: PeekGroup[];
  empty?: ReactNode;
  footer?: { label: string; onClick: () => void };
}

/** One peek row — shared by the rail peeks and the tab-bar history dropdown. */
export function PeekRowView({ row }: { row: PeekRow }) {
  return (
    <div className="rail-peek__row">
      <button
        type="button"
        className={`rail-peek__open${row.leading ? " rail-peek__open--lead" : ""}`}
        onClick={row.onOpen}
        role="menuitem"
      >
        {row.leading}
        <span className="rail-peek__title" title={row.title}>
          {row.title}
        </span>
        <ChatStatusMark activity={row.activity} />
        {row.sub ? <span className="rail-peek__sub">{row.sub}</span> : null}
      </button>
      {row.onRemove ? (
        <button
          type="button"
          className="rail-peek__remove"
          onClick={row.onRemove}
          aria-label={`Remove ${row.title} from favorites`}
          title="Remove from favorites"
        >
          <RailIcons.close />
        </button>
      ) : null}
    </div>
  );
}

function OrganizeMenu() {
  const { sort, setSort } = usePeekSort();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div className={`rail-peek__organize${open ? " is-open" : ""}`} ref={ref}>
      <button type="button" className="rail-peek__more" onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu" aria-expanded={open} aria-label="Organize by" title="Organize by">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" /><circle cx="8" cy="8" r="1.3" /><circle cx="12.5" cy="8" r="1.3" /></svg>
      </button>
      {open ? (
        <div className="rail-peek__menu" role="menu" aria-label="Organize by">
          <h6>Organize by</h6>
          {PEEK_SORTS.map((o) => (
            <button key={o.id} type="button" role="menuitemradio" aria-checked={sort === o.id}
              onClick={() => { setSort(o.id); setOpen(false); }}>
              {o.label}
              {sort === o.id ? <span className="rail-peek__check" aria-hidden="true">✓</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function RailPeek({ title, groups, empty, footer }: RailPeekProps) {
  const sort = usePeekSort((s) => s.sort);
  const visible = organizePeek(groups, sort).filter((g) => g.rows.length > 0);
  return (
    <>
      <header className="rail-peek__header">
        <b>{title}</b>
        <OrganizeMenu />
      </header>
      {visible.length === 0 && empty ? <p className="rail-peek__empty">{empty}</p> : null}
      {visible.map((g) => (
        <div className="rail-peek__group" key={g.title}>
          <h6>
            {g.pinned ? <RailIcons.pin /> : null}
            {g.color ? <i className="rail-peek__gdot" style={{ background: g.color }} aria-hidden="true" /> : null}
            {g.title}
          </h6>
          {g.rows.map((r) => (
            <PeekRowView key={`${g.title}:${r.id}`} row={r} />
          ))}
        </div>
      ))}
      {footer ? (
        <footer className="rail-peek__footer">
          <button type="button" onClick={footer.onClick}>
            {footer.label}
            <RailIcons.arrow />
          </button>
        </footer>
      ) : null}
    </>
  );
}

/** Compact relative time: "now", "12m", "3h", "Yesterday", "Mon", "Sep 3". */
export function relativeTime(iso?: string): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const mins = Math.floor((Date.now() - t) / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  if (hours < 48) return "Yesterday";
  const d = new Date(t);
  if (hours < 24 * 7) return d.toLocaleDateString(undefined, { weekday: "short" });
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
