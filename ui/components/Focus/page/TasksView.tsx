/**
 * Tasks (the Today | Tasks switch), sorted by what you do: Need you (teammates' asks, Pen + Jev ranked,
 * and app notices), Waiting on (your asks + promises Pen found), To do (your tasks + decisions).
 * One filter at a time. Plus the task row the goal page reuses. Checking a box edits the source
 * markdown through the done endpoint, so every agent sees it.
 */
import { dedupeItems } from "../../../../src/core/collab/sameItem";
import { useEffect, useState, type ReactNode } from "react";
import { focusApi, type FocusGoal, type Task, type TasksResult } from "./focusApi";
import { goalLabel, taskDue } from "./fmt";
import { TaskCheckIcon } from "./icons";
import type { BriefItem } from "./brief";
import type { OnReview } from "./BriefCards";
import { isAgentTask, TodoSection } from "./TodoSection";

export function TaskRow({ t, three, onToggled }: { t: Task; three: FocusGoal[]; onToggled: () => void }) {
  const [pending, setPending] = useState<boolean | null>(null);
  const done = pending ?? t.status === "done";
  const entity = t.entity_ref ? t.entity_ref.split("/").pop()!.replace(/-/g, " ") : "";
  const meta = [taskDue(t.due), entity].filter(Boolean).join(" · ");
  const owner = t.owner && !/^(me|user|you|self)$/i.test(t.owner) ? t.owner : "";
  // Tag by goal name when it's one of your three; anything else stays a quiet grey code.
  const lab = goalLabel(three, t.goal_id);
  const toggle = async () => {
    const next = !done;
    setPending(next);
    await focusApi.setTaskDone(t.id, next).catch(() => undefined);
    onToggled();
    setPending(null);
  };
  return (
    <div className={`hrow${done ? " done" : ""}`}>
      <button type="button" className="hchk" disabled={pending !== null} aria-label={done ? "Reopen" : "Mark done"} onClick={() => void toggle()}>
        <TaskCheckIcon />
      </button>
      <div className="hrt"><b>{t.title}</b>{meta ? <span>{meta}</span> : null}</div>
      {owner ? <em className="hk">{owner}</em> : null}
      {t.goal_id ? (
        <span className={`hg${lab ? " on" : ""}`} title={lab ? `Priority goal: ${three.find((g) => g.id === t.goal_id)?.title ?? ""}` : "Not a priority goal"}>
          {lab || t.goal_id}
        </span>
      ) : null}
    </div>
  );
}


export type TaskFilter = "need" | "wait" | "todo";
const LABEL: Record<TaskFilter, string> = { need: "Need you", wait: "Waiting on", todo: "To do" };

export function TasksView({ data, three, onChanged, asked, waiting, asks = 0, waits = 0, scrollTo, decisions = [], onReview = () => undefined, filter = "need", onFilter, pick, skip = [], hasActs = false }: {
  data: TasksResult | null; three: FocusGoal[]; onChanged: () => void; decisions?: BriefItem[]; onReview?: OnReview;
  /** Need you / Waiting on lists (rendered by the page, which has the feed) and their counts. */
  asked?: ReactNode; waiting?: ReactNode; asks?: number; waits?: number; scrollTo?: string | null;
  filter?: TaskFilter; onFilter?: (f: TaskFilter) => void;
  /** The People / Apps dropdown, right of the filters. */
  pick?: ReactNode;
  /** Titles already shown as an ask or a Waiting on: those tasks aren't repeated in To do. */
  skip?: string[];
  /** Goal work (confirm goals, review proposed) shows in Need you but isn't counted. */
  hasActs?: boolean;
}) {
  const tasks = data?.tasks ?? [];
  // Same work said differently counts once: shown as an ask / Waiting on / plan item, or another task.
  const live = dedupeItems(tasks.filter((t) => t.status === "open"), (t) => t.title, skip);
  const open = live.filter((t) => !isAgentTask(t)), agents = live.filter(isAgentTask);
  const done = tasks.filter((t) => t.status === "done").slice(0, 10);
  useEffect(() => { if (scrollTo) document.getElementById(scrollTo)?.scrollIntoView?.({ block: "start" }); }, [scrollTo]);
  const n: Record<TaskFilter, number> = { need: asks, wait: waits, todo: open.length + decisions.length };
  const empty = (t: string) => <section className="hempty"><p>{t}</p></section>;
  const group = (title: string, items: Task[]) =>
    items.length ? (
      <details className="hfold"><summary>{title} <em>{items.length}</em></summary>
        {items.map((t) => <TaskRow key={t.id} t={t} three={three} onToggled={onChanged} />)}
      </details>
    ) : null;
  return (
    <>
      <h2 className="hero-title">Tasks</h2>
      <div className="hfilter-bar">
        <div className="hfilters" role="tablist" aria-label="Tasks by what you do">
          {(["need", "wait", "todo"] as const).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={filter === k} className={filter === k ? "on" : ""} onClick={() => onFilter?.(k)}>
              {LABEL[k]} <em>{n[k]}</em>
            </button>
          ))}
        </div>
        {filter === "todo" ? null : pick}
      </div>
      {filter === "need" ? (asks || hasActs ? asked : empty("Nothing needs you right now."))
        : filter === "wait" ? (waits ? waiting : empty("You're not waiting on anyone."))
        : open.length || done.length || decisions.length ? <><TodoSection tasks={open} decisions={decisions} agents={agents} three={three} onChanged={onChanged} onReview={onReview} />{group("Recently done", done)}</> : (
        <section className="hempty">
          <b>No tasks yet</b>
          <p>Tasks come from your goals&apos; tactical steps and the Open Items on your wiki pages. Confirm goals on Today, or ask your agent to add one.</p>
        </section>
      )}
    </>
  );
}
