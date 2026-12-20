/**
 * FocusPeek — the rail logo's hover card. One job: a one-glance answer to "is my time going to
 * what matters?" Header: is my agent working. Body: your three, one line each, with this week's
 * hours. Footer: share of the week on these + Open Focus. Each row opens that goal; the next step,
 * evidence and targets live on the Focus page (and in each row's tooltip), not here.
 */
import { openFocusAsks } from "../Focus/page/focusNav";
import { useCallback, useEffect, useRef, useState } from "react";
import { getGatewayHttpBase } from "../../utils/gatewayHttpBase";
import { RailIcons } from "./railIcons";
import { useNeedsToday } from "../../stores/useNeedsYou";
import { openNoticeOwner } from "../../stores/noticeOs";
import { MentionPill } from "../common/mentionPill";
import type { Notice } from "../../../src/core/types/notices";
import "./FocusPeek.css";

/** Mention notices read "Amir: Own the pricing copy"; the peek shows the ask and the person as a pill. */
// Mention notices name the person in the title. Pull it out so the pill is the person, not "Your turn".
const PEEK_PATTERNS: Array<[RegExp, (m: RegExpMatchArray) => [string, string]]> = [
  [/^Your turn: (\S+) finished (.+)$/, (m) => [m[1], `Your turn: ${m[2]}`]],
  [/^(\S+) can't take it: (.+)$/, (m) => [m[1], `Can't take it: ${m[2]}`]],
  [/^(\S+) is checking in: (.+)$/, (m) => [m[1], `Checking in: ${m[2]}`]],
  [/^(\S+) replied: (.+)$/, (m) => [m[1], `Replied: ${m[2]}`]],
  [/^(\S+) needs your reply: (.+)$/, (m) => [m[1], `Needs reply: ${m[2]}`]],
  [/^([^:]+): (.+)$/, (m) => [m[1], m[2]]],
];
export function peekParts(n: Notice): { from: string | null; title: string } {
  if (!n.kind.startsWith("mention") || n.kind === "mention.due") return { from: null, title: n.title };
  for (const [re, f] of PEEK_PATTERNS) { const m = n.title.match(re); if (m) { const [from, title] = f(m); return { from, title }; } }
  return { from: null, title: n.title };
}

interface FocusGoalLite {
  id: string;
  title: string;
  target?: string;
  due?: string;
  why: string;
  signals?: { hours7?: number };
}

interface FocusStateLite {
  three: FocusGoalLite[];
  alignedPct: number | null;
  next: { title: string; goalId: string; due?: string } | null;
}

const REFRESH_MS = 60_000;

function fmtDue(due?: string): string {
  if (!due) return "";
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(due) ? `${due}T12:00` : due);
  return Number.isNaN(d.getTime()) ? `by ${due}` : `by ${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

/** A goal name you can read in one glance: first clause, at most ~28 characters on a word boundary. */
export function shortTitle(title: string, max = 28): string {
  const clause = title.split(/\s+(?:and|for|on|with|by|to)\s+|[,:;—–]/i)[0].trim() || title;
  if (clause.length <= max) return clause;
  const words = clause.split(/\s+/);
  let out = words[0];
  for (const w of words.slice(1)) {
    if (`${out} ${w}`.length > max) break;
    out = `${out} ${w}`;
  }
  return out;
}

export type FocusPace = "on" | "risk" | "off";

/** Same read as the Home dashboard: 1h+ this week moved it, some time barely touched it, none is cold. */
export function paceOf(hours?: number): FocusPace {
  return !hours || hours <= 0 ? "off" : hours >= 1 ? "on" : "risk";
}

/** Hours this week, glanceable: "7.6h", "<1h" or "—" when nothing touched it yet. */
export function fmtHours(h?: number): string {
  if (!h || h <= 0) return "—";
  return h < 1 ? "<1h" : `${Math.round(h * 10) / 10}h`;
}

export function useFocusState() {
  const [state, setState] = useState<FocusStateLite | null>(null);
  const lastFetch = useRef(0);
  const refresh = useCallback(async (force = false) => {
    if (!force && Date.now() - lastFetch.current < REFRESH_MS) return;
    lastFetch.current = Date.now();
    try {
      const res = await fetch(`${getGatewayHttpBase()}/api/workspace/focus`);
      if (res.ok) setState((await res.json()) as FocusStateLite);
      else setState((prev) => prev ?? { three: [], alignedPct: null, next: null });
    } catch {
      /* gateway restarting — keep the last good state */
    }
  }, []);
  useEffect(() => {
    void refresh(true);
  }, [refresh]);
  return { state, refresh };
}

interface FocusPeekProps {
  status: React.ReactNode;
  /** Open Focus; with a goal id, Focus opens that goal's detail view. */
  onOpen: (goalId?: string) => void;
}

export function FocusPeek({ status, onOpen }: FocusPeekProps) {
  const { state, refresh } = useFocusState();
  const three = state?.three ?? [];
  // count = Pen's badge = Today's "N need you"; "more" is everything after the one shown.
  const { needs, count } = useNeedsToday();
  const shown = needs.length ? 1 : 0;
  return (
    <div className="focus-peek" onMouseEnter={() => void refresh()} onFocus={() => void refresh()}>
      <header className="rail-peek__header">
        <b>Focus</b>
        <span>{status}</span>
      </header>
      {count ? (
        <div className="focus-peek__needs">
          {/* One thing, not a truncated list: the top item, then the rest is one tap away in Focus. */}
          {needs[0] ? <button type="button" role="menuitem" className="focus-peek__need" onClick={() => openNoticeOwner(needs[0].owner, needs[0].key)}
            title={[needs[0].title, needs[0].body].filter(Boolean).join(" · ")}>
            <i aria-hidden="true" />
            <span className="focus-peek__title">{shortTitle(peekParts(needs[0]).title, 34)}</span>
            {peekParts(needs[0]).from ? <MentionPill name={peekParts(needs[0]).from!} /> : null}
          </button> : null}
          {count > shown ? (
            <button type="button" role="menuitem" className="focus-peek__more" onClick={() => { onOpen(); openFocusAsks(); }}>
              {count - shown} more need you
            </button>
          ) : null}
        </div>
      ) : null}
      {three.length ? (
        <ul className="focus-peek__three">
          {three.map((g) => (
            <li key={g.id}>
              <button
                type="button"
                onClick={() => onOpen(g.id)}
                role="menuitem"
                title={[g.title, g.target, fmtDue(g.due), g.why].filter(Boolean).join(" · ")}
              >
                <span className="focus-peek__title">{shortTitle(g.title)}</span>
                <span
                  className={`focus-peek__meter is-${paceOf(g.signals?.hours7)}`}
                  role="img"
                  aria-label={`${fmtHours(g.signals?.hours7)} this week`}
                >
                  <i style={{ width: `${Math.round(Math.min(1, (g.signals?.hours7 ?? 0) / 5) * 100)}%` }} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="rail-peek__empty">{state ? "No goals yet. Open Focus and Pen will draft them." : "Loading your priority goals…"}</p>
      )}
      <footer className="rail-peek__footer focus-peek__foot">
        {state?.alignedPct != null ? (
          <span className="focus-peek__aligned" title="Share of this week's tracked work that touched these three">
            <b>{state.alignedPct}%</b> of this week
          </span>
        ) : (
          <span />
        )}
        <button type="button" onClick={() => onOpen()}>
          Open Focus
          <RailIcons.arrow />
        </button>
      </footer>
    </div>
  );
}

/** Open one goal on the native Focus page (re-exported for the rail and nudges). */
export { openFocusGoal } from "../Focus/page/focusNav";
