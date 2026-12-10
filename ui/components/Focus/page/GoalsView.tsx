/**
 * Goals tab: pick and order your priority goals (Move up, Remove, Swap in), see which other goals have
 * open work, and the quiet ones folded. Today never lists goals; it only shows goal work that needs you.
 */
import { useState } from "react";
import { focusApi, openChat, type FocusGoal, type Task } from "./focusApi";
import { goalLabel, goalSub, hours } from "./fmt";
import { todayKey } from "./brief";
import { AgentIcon, PenIcon } from "./icons";
import { picksFrom } from "./EditThree";
import { GoalsEmpty, GoalsTree } from "./GoalsTree";
import type { FocusData } from "./useFocusData";
import type { FocusFeed } from "../focusBridge";

type Open = (view: "goal" | "edit", id?: string, opts?: { own?: boolean }) => void;
interface Stats { open: number; late: number; need: number; next: string }

function stats(g: FocusGoal, three: FocusGoal[], tasks: Task[], feed: FocusFeed): Stats {
  const mine = tasks.filter((t) => t.status === "open" && t.goal_id === g.id);
  const today = todayKey(), label = goalLabel(three, g.id) ?? g.title;
  const late = mine.filter((t) => t.due && t.due < today).length;
  const need = feed.asks.filter((a) => a.goal && (a.goal === label || g.title.includes(a.goal))).length;
  return { open: mine.length, late, need, next: g.nextStep || mine[0]?.title || "" };
}
function health(s: Stats): [string, string] {
  if (s.late) return ["risk", "At risk"];
  if (s.need) return ["watch", "Needs you"];
  return s.open ? ["on", "On track"] : ["idle", "No open work"];
}
const statLine = (s: Stats) => [s.open ? `${s.open} open` : "", s.late ? `${s.late} late` : "", s.need ? `${s.need} need you` : ""].filter(Boolean).join(" · ");

function GoalCard({ g, i, s, open, move, drop }: { g: FocusGoal; i: number; s: Stats; open: Open; move?: () => void; drop: () => void }) {
  const [hc, hl] = health(s);
  const [menu, setMenu] = useState(false);
  const week = (g.signals?.hours7 ?? 0) >= 0.1 ? `${hours(g.signals?.hours7)} this week` : "";
  const meta = [statLine(s), week].filter(Boolean).join(" · ");
  const work = () => openChat(`Let's work on my priority goal "${g.title}". Look at its open items and next step, tell me the one thing to do now, and do what you can.`);
  const item = (label: string, on: () => void) => <button type="button" role="menuitem" onClick={() => { setMenu(false); on(); }}>{label}</button>;
  return (
    <div className="hgoal">
      <i className="hgoal-n">{i + 1}</i>
      <div className="hgoal-b">
        <button type="button" className="hgoal-t" onClick={() => open("goal", g.id)}>{g.title}<em className={`hgoal-h is-${hc}`}>{hl}</em></button>
        {meta ? <p className="hgoal-m">{meta}</p> : null}
        <p className="hgoal-next">{s.next ? `Next: ${s.next}` : "Pen will suggest a next step"}</p>
      </div>
      <button type="button" className="hgoal-work hpen-work" title="Work on it with Pen" onClick={work}><PenIcon />Work on it</button>
      <div className="hmenu" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setMenu(false); }}>
        <button type="button" className="hmenu-dots" aria-label="Goal options" aria-expanded={menu} onClick={() => setMenu(!menu)}>&hellip;</button>
        {menu ? <div className="hmenu-pop" role="menu">{item("Edit", () => open("edit", g.id))}{move ? item("Move up", move) : null}{item("Remove from priorities", drop)}</div> : null}
      </div>
    </div>
  );
}

export function GoalsView({ d, feed, open }: { d: FocusData; feed: FocusFeed; open: Open }) {
  const [quiet, setQuiet] = useState(false);
  const [busy, setBusy] = useState(false);
  const three = d.three, tasks = d.tasks?.tasks ?? [];
  const pick = d.state?.source === "pen" && !d.state?.confirmed;
  const pct = d.state?.alignedPct;
  const save = async (next: FocusGoal[]) => {
    setBusy(true);
    try { d.setState(await focusApi.saveThree(picksFrom(next))); } catch { /* keep */ }
    setBusy(false);
  };
  const others = (d.state?.candidates ?? []).filter((g) => !three.some((t) => t.id === g.id))
    .map((g) => ({ g, s: stats(g, three, tasks, feed) }));
  const active = others.filter((o) => o.s.open || o.s.need).sort((a, b) => b.s.need - a.s.need || b.s.late - a.s.late || b.s.open - a.s.open);
  const still = others.filter((o) => !o.s.open && !o.s.need);
  const swap = (g: FocusGoal) => void save(three.length < 3 ? [...three, g] : [...three.slice(0, 2), g]);
  const busyOther = three.length >= 3 ? active.find((o) => o.s.need || o.s.late) : undefined;
  return (
    <div id="view-goals" className={busy ? "is-busy" : ""}>
      <h2 className="hero-title">Goals</h2>
      <p className="hgoals-sub">Priority goals decide what goes first. Work for other goals still shows, and still leads when it&apos;s late or blocking someone.</p>
      <section className="hsec">
        <h4>Priority goals {pick ? <em className="t3pick" title="Pen picked these from your goals and activity">Pen&apos;s picks</em> : null}
          <button type="button" className="t3link hgoals-edit" onClick={() => open("edit")}>{three.length ? "Change" : "Pick your three"}</button></h4>
        <div className="hgoals">{three.map((g, i) => (
          <GoalCard key={g.id} g={g} i={i} s={stats(g, three, tasks, feed)} open={open}
            move={i ? () => void save([...three.slice(0, i - 1), g, three[i - 1], ...three.slice(i + 1)]) : undefined}
            drop={() => void save(three.filter((x) => x.id !== g.id))} />
        ))}</div>
        {three.length < 3 ? <p className="hgoals-empty">{three.length ? "Room for one more. Pick a goal below." : "No priority goals yet. Pick up to three and Pen ranks their work first."}</p> : null}
        {pct == null || !three.length ? null : (
          <p className="t3aligned"><span className="t3bar"><i style={{ width: `${Math.min(100, pct)}%` }} /></span><b>{pct}%</b> of this week&apos;s chat time went to these</p>
        )}
      </section>
      {active.length ? (
        <section className="hsec">
          <h4>Other goals with open work <em>{active.length}</em></h4>
          {busyOther ? <p className="hpen hgoals-hint"><i className="hpen-mk"><AgentIcon /></i><span>{statLine(busyOther.s)} on {busyOther.g.title}, and it isn&apos;t a priority goal. Swap it in for {three[2].title}, or leave it: it still ranks below your priorities at equal urgency.</span></p> : null}
          <div className="hgoals">{active.map(({ g, s }) => (
            <div key={g.id} className="hrow hgoal-other">
              <div className="hrt"><b>{g.title}</b><span>{statLine(s)}</span></div>
              <button type="button" className="hquiet is-on" onClick={() => swap(g)}>{three.length < 3 ? "Make a priority" : "Swap in"}</button>
            </div>
          ))}</div>
        </section>
      ) : null}
      {still.length ? (
        <details className="hfold" open={quiet} onToggle={(e) => setQuiet((e.target as HTMLDetailsElement).open)}>
          <summary>Quiet goals <em>{still.length}</em><span>No open work</span></summary>
          {still.map(({ g }) => (
            <div key={g.id} className="hrow hgoal-other">
              <div className="hrt"><b>{g.title}</b>{goalSub(g) ? <span>{goalSub(g)}</span> : null}</div>
              <button type="button" className="hquiet" onClick={() => swap(g)}>{three.length < 3 ? "Make a priority" : "Swap in"}</button>
            </div>
          ))}
        </details>
      ) : null}
      <section className="hsec">
        <h4>All goals {d.goals?.goals.length ? <em>{d.goals.goals.length}</em> : null}</h4>
        {!d.goals ? null : d.goals.isEmpty ? (
          <GoalsEmpty onWrite={() => open("edit", undefined, { own: true })}
            onDraft={async () => { const s = await d.reloadState(); const ok = !!s?.three?.length; if (ok) open("edit"); return ok; }} />
        ) : <GoalsTree data={d.goals} canOpen={(id) => !!d.find(id)} onOpen={(id) => open("goal", id)} onChanged={() => void d.reloadGoals()} />}
      </section>
    </div>
  );
}
