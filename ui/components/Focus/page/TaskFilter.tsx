/**
 * One compact dropdown next to Need you / Waiting on / To do: narrow the list to one person or one
 * source (an app, Billing, Connectors…). Options come from what's in the feed right now, with counts.
 */
import type { FocusFeed } from "../focusBridge";

export type Pick = { kind: "person" | "source"; value: string } | null;

const who = (n: string) => String(n || "").trim();

export function narrow(feed: FocusFeed, p: Pick): FocusFeed {
  if (!p) return feed;
  const person = (n: string) => p.kind === "person" && who(n) === p.value;
  return {
    ...feed,
    asks: feed.asks.filter((a) => person(a.fromName)),
    theirTurn: (feed.theirTurn ?? []).filter((a) => person(a.fromName)),
    waiting: feed.waiting.filter((w) => person(w.toName)),
    needs: feed.needs.filter((n) => (n.mention ? person(n.from) : p.kind === "source" && n.menu.source === p.value)),
  };
}

function options(feed: FocusFeed) {
  const people = new Map<string, number>(), sources = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => { if (k) m.set(k, (m.get(k) ?? 0) + 1); };
  feed.asks.forEach((a) => bump(people, who(a.fromName)));
  (feed.theirTurn ?? []).forEach((a) => bump(people, who(a.fromName)));
  feed.waiting.forEach((w) => bump(people, who(w.toName)));
  feed.needs.filter((n) => !n.mention).forEach((n) => bump(sources, n.menu.source));
  const sort = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { people: sort(people), sources: sort(sources) };
}

export function TaskFilter({ feed, value, onChange }: { feed: FocusFeed; value: Pick; onChange: (p: Pick) => void }) {
  const { people, sources } = options(feed);
  if (!people.length && !sources.length) return null;
  const v = value ? `${value.kind}:${value.value}` : "";
  return (
    <label className={`hpick${value ? " on" : ""}`}>
      <span className="sr-only">Filter by person or source</span>
      <select value={v} onChange={(e) => {
        const [k, ...rest] = e.target.value.split(":");
        onChange(k ? { kind: k as "person" | "source", value: rest.join(":") } : null);
      }}>
        <option value="">Everyone and everything</option>
        {people.length ? <optgroup label="People">{people.map(([n, c]) => <option key={n} value={`person:${n}`}>{n} · {c}</option>)}</optgroup> : null}
        {sources.length ? <optgroup label="Apps and Papr">{sources.map(([n, c]) => <option key={n} value={`source:${n}`}>{n} · {c}</option>)}</optgroup> : null}
      </select>
    </label>
  );
}
