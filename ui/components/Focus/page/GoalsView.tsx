/**
 * Goals tab: your priority goals as cards (how they're doing, the next step, Work on it with Pen),
 * then every workspace goal. Today only links here; editing and picking happen on this tab.
 */
import { openChat, type FocusGoal, type Task } from "./focusApi";
import { goalLabel, goalSub, hours } from "./fmt";
import { todayKey } from "./brief";
import { AgentIcon } from "./icons";
import { GoalsEmpty, GoalsTree } from "./GoalsTree";
import type { FocusData } from "./useFocusData";
import type { FocusFeed } from "../focusBridge";

type Open = (view: "goal" | "edit", id?: string, opts?: { own?: boolean }) => void;

function health(late: number, need: number, open: number): [string, string] {
  if (late) return ["risk", "At risk"];
  if (need) return ["watch", "Needs you"];
  return open ? ["on", "On track"] : ["idle", "No open work"];
}

function GoalCard({ g, i, three, tasks, feed, open }: { g: FocusGoal; i: number; three: FocusGoal[]; tasks: Task[]; feed: FocusFeed; open: Open }) {
  const mine = tasks.filter((t) => t.status === "open" && t.goal_id === g.id);
  const today = todayKey();
  const late = mine.filter((t) => t.due && t.due < today).length;
  const label = goalLabel(three, g.id);
  const need = label ? feed.asks.filter((a) => a.goal === label).length : 0;
  const [hc, hl] = health(late, need, mine.length);
  const week = (g.signals?.hours7 ?? 0) >= 0.1 ? `${hours(g.signals?.hours7)} this week` : "";
  const sub = goalSub(g);
  const meta = [sub.startsWith("Next:") ? "" : sub, mine.length ? `${mine.length} open` : "", late ? `${late} late` : "", need ? `${need} need you` : "", week].filter(Boolean);
  const next = g.nextStep || mine[0]?.title || "";
  const work = () => openChat(`Let's work on my priority goal "${g.title}". Look at its open items and next step, tell me the one thing to do now, and do what you can.`);
  return (
    <article className="hgoal">
      <i className="hgoal-n">{i + 1}</i>
      <div className="hgoal-b">
        <button type="button" className="hgoal-t" onClick={() => open("goal", g.id)}>{g.title}<em className={`hgoal-h is-${hc}`}>{hl}</em></button>
        {meta.length ? <p className="hgoal-m">{meta.join(" · ")}</p> : null}
        {next ? <p className="hgoal-next">Next: {next}</p> : null}
        <footer>
          <button type="button" className="hgo hgoal-work" onClick={work}><AgentIcon />Work on it with Pen</button>
          <span><button type="button" className="hquiet" onClick={() => open("goal", g.id)}>Open</button>
            <button type="button" className="hquiet" onClick={() => open("edit", g.id)}>Edit</button></span>
        </footer>
      </div>
    </article>
  );
}

export function GoalsView({ d, feed, open }: { d: FocusData; feed: FocusFeed; open: Open }) {
  const three = d.three, tasks = d.tasks?.tasks ?? [];
  const pick = d.state?.source === "pen" && !d.state?.confirmed;
  const pct = d.state?.alignedPct;
  return (
    <div id="view-goals">
      <h2 className="hero-title">Goals</h2>
      <p className="hgoals-sub">Priority goals decide what goes first. Work for other goals still shows, and still leads when it&apos;s late or blocking someone.</p>
      <section className="hsec">
        <h4>Priority goals {pick ? <em className="t3pick" title="Pen picked these from your goals and activity">Pen&apos;s picks</em> : null}
          <button type="button" className="t3link hgoals-edit" onClick={() => open("edit")}>{three.length ? "Change" : "Pick your three"}</button></h4>
        {three.length ? three.map((g, i) => <GoalCard key={g.id} g={g} i={i} three={three} tasks={tasks} feed={feed} open={open} />)
          : <p className="hgoals-empty">No priority goals yet. Pick up to three and Pen ranks their work first.</p>}
        {pct == null || !three.length ? null : (
          <p className="t3aligned"><span className="t3bar"><i style={{ width: `${Math.min(100, pct)}%` }} /></span><b>{pct}%</b> of this week&apos;s chat time went to these</p>
        )}
      </section>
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
