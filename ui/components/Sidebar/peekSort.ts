/**
 * Rail peek "Organize by": date (default), group, or person. One choice shared by Chats, Apps and Docs,
 * saved on this device. Pinned always stays on top; only the rest is re-bucketed.
 */
import { create } from "zustand";
import type { PeekGroup, PeekRow } from "./RailPeek";

export type PeekSort = "date" | "group" | "person";
export const PEEK_SORTS: { id: PeekSort; label: string }[] = [
  { id: "date", label: "Date" },
  { id: "group", label: "Group" },
  { id: "person", label: "Person" },
];

const KEY = "papr.railPeekSort";
const read = (): PeekSort => {
  try {
    const v = localStorage.getItem(KEY);
    return v === "group" || v === "person" ? v : "date";
  } catch {
    return "date";
  }
};

export const usePeekSort = create<{ sort: PeekSort; setSort: (s: PeekSort) => void }>((set) => ({
  sort: read(),
  setSort: (sort) => {
    try { localStorage.setItem(KEY, sort); } catch { /* private mode: keep it for this session */ }
    set({ sort });
  },
}));

const NO_GROUP = "Not in a group";
const JUST_YOU = "Just you";
const DAY = 86_400_000;

function dayBucket(iso: string | undefined, now: number): string {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (Number.isNaN(t)) return "Earlier";
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (t >= midnight) return "Today";
  if (t >= midnight - DAY) return "Yesterday";
  if (t >= midnight - 6 * DAY) return "This week";
  return "Earlier";
}

/** Re-bucket a peek's rows. Rows keep their incoming order (most recent first) inside each bucket. */
export function organizePeek(groups: PeekGroup[], sort: PeekSort, now = Date.now()): PeekGroup[] {
  if (sort === "date" && !groups.some((g) => !g.pinned && g.rows.some((r) => r.at))) return groups;
  const pinned = groups.filter((g) => g.pinned);
  const rows = groups.filter((g) => !g.pinned).flatMap((g) => g.rows);
  const out = new Map<string, PeekGroup>();
  const add = (title: string, row: PeekRow, color?: string) => {
    const g = out.get(title) ?? { title, color, rows: [] };
    g.rows.push(row);
    out.set(title, g);
  };
  if (sort === "group") {
    for (const r of rows) add(r.group?.name ?? NO_GROUP, r, r.group?.color);
    moveLast(out, NO_GROUP);
  } else if (sort === "person") {
    for (const r of rows) {
      if (!r.people?.length) add(JUST_YOU, r);
      else for (const p of r.people) add(p, r);
    }
    moveLast(out, JUST_YOU);
  } else {
    for (const k of ["Today", "Yesterday", "This week", "Earlier"]) out.set(k, { title: k, rows: [] });
    for (const r of rows) add(dayBucket(r.at, now), r);
  }
  return [...pinned, ...[...out.values()].filter((g) => g.rows.length)];
}

function moveLast(m: Map<string, PeekGroup>, key: string): void {
  const v = m.get(key);
  if (!v) return;
  m.delete(key);
  m.set(key, v);
}
