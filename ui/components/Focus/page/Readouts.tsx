/**
 * "Did it work?" — one line per item you checked off ~14 days ago: the goal's number then → now.
 * Mark done ends the task; this closes the loop on whether the time paid off. Shown above the plan,
 * only when something is due (nothing due = nothing shown).
 */
import { useEffect, useState } from "react";
import { focusApi, type Readout } from "./focusApi";

export const VERDICT: Record<NonNullable<Readout["verdict"]>, string> = {
  up: "It worked",
  down: "It went down",
  flat: "No change",
  no_data: "No new numbers yet",
};

const fmtNum = (n: number) => (Math.abs(n) >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(Math.round(n * 10) / 10));

export function readoutLine(r: Readout): string {
  const after = r.after == null ? "?" : fmtNum(r.after);
  return `${r.title.replace(/\s*\(G\d+\)\s*$/, "")} → ${r.label.toLowerCase()} ${fmtNum(r.before)} → ${after}`;
}

function useReadouts(goal?: string) {
  const [rows, setRows] = useState<Readout[]>([]);
  useEffect(() => {
    let live = true;
    const load = () => void focusApi.readouts(goal).then((d) => live && setRows(Array.isArray(d?.rows) ? d.rows : [])).catch(() => undefined);
    load();
    const on = (e: Event) => { if ((e as CustomEvent).detail?.type === "focus:changed") load(); };
    window.addEventListener("gateway-broadcast", on);
    return () => { live = false; window.removeEventListener("gateway-broadcast", on); };
  }, [goal]);
  return rows;
}

function Row({ r }: { r: Readout }) {
  const v = r.verdict ?? "no_data";
  return (
    <li className={`readout is-${v}`}>
      <span className="readout-line">{readoutLine(r)}</span>
      <b className="readout-verdict">{VERDICT[v]}</b>
    </li>
  );
}

/** Today: readouts due now. */
export function ReadoutsDue() {
  const rows = useReadouts();
  if (!rows.length) return null;
  return (
    <section className="hsec readouts"><h4>Did it work?</h4>
      <ul>{rows.map((r) => <Row key={r.key} r={r} />)}</ul>
    </section>
  );
}

/** Goal page: what you did for this goal and what it changed. */
export function GoalReadouts({ goalId }: { goalId: string }) {
  const rows = useReadouts(goalId).filter((r) => r.verdict);
  if (!rows.length) return null;
  return (
    <section className="hsec readouts"><h4>What moved it</h4>
      <ul>{rows.map((r) => <Row key={r.key} r={r} />)}</ul>
    </section>
  );
}
