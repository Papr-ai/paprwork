/**
 * To do (All tasks): your tasks and the brief's pending decisions in one list, ranked by date
 * (late first, then soonest, undated last). The first one is a card, "Next for you", with its action;
 * the rest are rows. A decision carries a Decide tag and opens Pen with the options drafted.
 */
import { focusApi, openChat, type FocusGoal, type Task } from "./focusApi";
import { agentPrompt, itemTitle, type BriefItem } from "./brief";
import { type OnReview } from "./BriefCards";
import { dueRank } from "../../../../src/core/collab/dueTag";
import { DueChip } from "./DueChip";
import { goalLabel } from "./fmt";
import { TaskRow } from "./TasksView";

type Todo = { kind: "task"; t: Task; due: string | null } | { kind: "decide"; i: BriefItem; due: string | null };

export function rankTodos(tasks: Task[], decisions: BriefItem[]): Todo[] {
  const all: Todo[] = [...decisions.map((i) => ({ kind: "decide" as const, i, due: null })), ...tasks.map((t) => ({ kind: "task" as const, t, due: t.due }))];
  // Same date tier: a decision first (someone usually waits on it), then input order.
  return all.map((x, k) => ({ x, k })).sort((a, b) => dueRank(a.x.due) - dueRank(b.x.due) || Number(b.x.kind === "decide") - Number(a.x.kind === "decide") || a.k - b.k).map(({ x }) => x);
}

function DecideRow({ i, onReview }: { i: BriefItem; onReview: OnReview }) {
  return (
    <div className="hrow hdecide">
      <div className="hrt"><b><em className="htag">Decide</em>{itemTitle(i)}</b>{i.why ? <span>{i.why}</span> : null}</div>
      <button type="button" className="t3link" onClick={() => openChat(agentPrompt(i))}>Decide with Pen</button>
      <button type="button" className="t3link" title="Decided, or not mine to decide" onClick={() => onReview(i, "complete")}>Close</button>
    </div>
  );
}

function NextCard({ x, three, onChanged, onReview }: { x: Todo; three: FocusGoal[]; onChanged: () => void; onReview: OnReview }) {
  const title = x.kind === "task" ? x.t.title : itemTitle(x.i);
  const goal = x.kind === "task" ? goalLabel(three, x.t.goal_id) : "";
  const done = async () => { if (x.kind === "task") { await focusApi.setTaskDone(x.t.id, true).catch(() => undefined); onChanged(); } else onReview(x.i, "complete"); };
  const start = () => openChat(x.kind === "decide" ? agentPrompt(x.i) : `Help me get this done: "${title}". Break it into the first concrete step and do what you can.`);
  return (
    <section className="hfocus htodo-next">
      <header><small>Next for you</small>{x.kind === "decide" ? <em className="htag">Decide</em> : null}<DueChip due={x.due} />{goal ? <em className="hchip" title={`Moves ${goal}`}>{goal}</em> : null}</header>
      <h3>{title}</h3>
      {x.kind === "decide" && x.i.why ? <p>{x.i.why}</p> : null}
      <div className="hfocus-acts">
        <button type="button" className="hfocus-primary" onClick={start}>{x.kind === "decide" ? "Decide with Pen" : "Start in chat"}</button>
        <button type="button" className="hfocus-ghost" onClick={() => void done()}>{x.kind === "decide" ? "Close" : "Mark done"}</button>
      </div>
    </section>
  );
}

export function TodoSection({ tasks, decisions, three, onChanged, onReview }: { tasks: Task[]; decisions: BriefItem[]; three: FocusGoal[]; onChanged: () => void; onReview: OnReview }) {
  const [first, ...rest] = rankTodos(tasks, decisions);
  if (!first) return null;
  return (
    <section className="hsec" id="todo"><h4>To do <em>{tasks.length + decisions.length}</em></h4>
      <NextCard x={first} three={three} onChanged={onChanged} onReview={onReview} />
      {rest.map((x) => x.kind === "task" ? <TaskRow key={x.t.id} t={x.t} three={three} onToggled={onChanged} /> : <DecideRow key={x.i._id} i={x.i} onReview={onReview} />)}
    </section>
  );
}
