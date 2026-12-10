/**
 * To do (Tasks): what's yours to do, in three plain groups. The first one is a card, "Next for you".
 * Then Decide (the brief's pending decisions), Your tasks (late first, then soonest, undated last), and
 * folded at the bottom the tasks Pen and agents own (not counted). Tasks that repeat an ask or a
 * Waiting on item are left out by the page: they already show there.
 */
import { useState } from "react";
import { focusApi, openChat, type FocusGoal, type Task } from "./focusApi";
import { agentPrompt, itemTitle, type BriefItem } from "./brief";
import { type OnReview } from "./BriefCards";
import { byRank } from "../../../../src/core/collab/rank";
import { DueChip } from "./DueChip";
import { goalLabel } from "./fmt";
import { TaskCheckIcon } from "./icons";

type Todo = { kind: "task"; t: Task; due: string | null } | { kind: "decide"; i: BriefItem; due: string | null };

export function rankTodos(tasks: Task[], decisions: BriefItem[], three: FocusGoal[] = []): Todo[] {
  const all: Todo[] = [...decisions.map((i) => ({ kind: "decide" as const, i, due: null })), ...tasks.map((t) => ({ kind: "task" as const, t, due: t.due }))];
  const ids = new Set(three.map((g) => g.id));
  // Late > today > later > undated; inside a tier priority-goal work, then decisions, then input order.
  return byRank(all, (x) => ({ due: x.due, decide: x.kind === "decide", priority: x.kind === "task" && !!x.t.goal_id && ids.has(x.t.goal_id) }));
}

/** Agent- or app-owned tasks: Pen is on them, you don't do them. */
export const isAgentTask = (t: Task) => /^(agent|papr|pen|system)$/i.test(String(t.owner || "").trim());

function Row({ t, three, onChanged }: { t: Task; three: FocusGoal[]; onChanged: () => void }) {
  const [pending, setPending] = useState<boolean | null>(null);
  const done = pending ?? t.status === "done";
  const where = t.entity_ref ? t.entity_ref.split("/").pop()!.replace(/-/g, " ") : "";
  const goal = goalLabel(three, t.goal_id);
  const toggle = async () => { setPending(!done); await focusApi.setTaskDone(t.id, !done).catch(() => undefined); onChanged(); setPending(null); };
  return (
    <div className={`hrow htodo${done ? " done" : ""}`}>
      <button type="button" className="hchk" disabled={pending !== null} aria-label={done ? "Reopen" : "Mark done"} onClick={() => void toggle()}><TaskCheckIcon /></button>
      <div className="hrt"><b>{t.title}</b>{where ? <span>{where}</span> : null}</div>
      <DueChip due={t.due} />
      {goal ? <em className="hchip" title={`Moves ${goal}`}>{goal}</em> : null}
    </div>
  );
}

function DecideRow({ i, onReview }: { i: BriefItem; onReview: OnReview }) {
  return (
    <div className="hrow hdecide">
      <i className="hdecide-mk" aria-hidden>?</i>
      <div className="hrt"><b>{itemTitle(i)}</b>{i.why ? <span>{i.why}</span> : null}</div>
      <button type="button" className="hquiet is-on" onClick={() => openChat(agentPrompt(i))}>Decide with Pen</button>
      <button type="button" className="hquiet" title="Decided, or not mine to decide" onClick={() => onReview(i, "complete")}>Close</button>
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
      <header><small>{x.kind === "decide" ? "Decide first" : "Next for you"}</small><DueChip due={x.due} />{goal ? <em className="hchip" title={`Moves ${goal}`}>{goal}</em> : null}</header>
      <h3>{title}</h3>
      {x.kind === "decide" && x.i.why ? <p>{x.i.why}</p> : null}
      <div className="hfocus-acts">
        <button type="button" className="hfocus-primary" onClick={start}>{x.kind === "decide" ? "Decide with Pen" : "Start in chat"}</button>
        <button type="button" className="hfocus-ghost" onClick={() => void done()}>{x.kind === "decide" ? "Close" : "Mark done"}</button>
      </div>
    </section>
  );
}

export function TodoSection({ tasks, decisions, agents = [], three, onChanged, onReview }: {
  tasks: Task[]; decisions: BriefItem[]; agents?: Task[]; three: FocusGoal[]; onChanged: () => void; onReview: OnReview;
}) {
  const [first, ...rest] = rankTodos(tasks, decisions, three);
  const dec = rest.filter((x): x is Extract<Todo, { kind: "decide" }> => x.kind === "decide");
  const mine = rest.filter((x): x is Extract<Todo, { kind: "task" }> => x.kind === "task");
  if (!first && !agents.length) return null;
  return (
    <div id="todo">
      {first ? <NextCard x={first} three={three} onChanged={onChanged} onReview={onReview} /> : null}
      {dec.length ? <section className="hsec"><h4>Decide <em>{dec.length}</em></h4>{dec.map((x) => <DecideRow key={x.i._id} i={x.i} onReview={onReview} />)}</section> : null}
      {mine.length ? <section className="hsec"><h4>Your tasks <em>{mine.length}</em></h4>{mine.map((x) => <Row key={x.t.id} t={x.t} three={three} onChanged={onChanged} />)}</section> : null}
      {agents.length ? (
        <details className="hfold"><summary>Pen and agents are on these <em>{agents.length}</em><span>Not counted</span></summary>
          {agents.map((t) => <Row key={t.id} t={t} three={three} onChanged={onChanged} />)}</details>
      ) : null}
    </div>
  );
}
