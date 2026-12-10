/**
 * The Focus page, native. Same experience as the Home app it replaces: day stepper, Today | All tasks,
 * and full-page sub-views for a goal, Edit your three and the Monday review.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { askText } from "../../../../src/resources/mini-app-sdk/papr-dialog";
import { fmtDay, itemTitle, type BriefItem } from "./brief";
import { useBrief } from "./useBrief";
import { goalNames, nameBrief } from "./goalNames";
import { useFocusData } from "./useFocusData";
import type { FocusAck, FocusFeed } from "../focusBridge";
import { useNeedsUi } from "./useNeedsUi";
import { TodayView } from "./TodayView";
import { TasksView, type TaskFilter } from "./TasksView";
import { GoalsView } from "./GoalsView";
import { goalActions } from "./GoalActions";
import { focusEnv } from "./focusApi";
import { useReviewDue } from "./WeekReview";
import { useNewWeek, WeekBanner } from "./WeekStory";
import { byRank } from "../../../../src/core/collab/rank";
import { goalLabel } from "./fmt";
import { AlsoNeeds, NeedHero, useMenu } from "./NeedsSection";
import { askItem } from "./PlanSection";
import { narrow, TaskFilter as PickFilter, type Pick } from "./TaskFilter";
import { goalFor } from "./useNeedsUi";
import { GoalDetail } from "./GoalDetail";
import { EditThree } from "./EditThree";
import { WeekReview } from "./WeekReview";
import { WeekStoryView } from "./WeekStory";
import "../weekStory.css";
import { DayNextIcon, DayPrevIcon } from "./icons";
import { FOCUS_OPEN_GOAL_EVENT, FOCUS_OPEN_ASKS_EVENT, takePendingFocusGoal, takePendingFocusAsks } from "./focusNav";
import { AskedOfYou } from "./AskedOfYou";
import { WaitingSection, splitWaiting } from "./WaitingSection";
import { onePlan, pickPlan } from "./asks";
import { pickDecisions, pickWaiting, todayKey } from "./brief";
import "../focusPage.css";

type Sub = { view: "goal" | "edit" | "review" | "week"; id?: string; own?: boolean; promote?: string } | null;

/** Needs you + Waiting on. Papr Work: notices + mention cards (focusBridge). Web: mentions from the server. */
export type UseFeed = () => { feed: FocusFeed; run: (op: string, args: Record<string, unknown>) => Promise<FocusAck> };

export function FocusPage({ useFeed }: { useFeed: UseFeed }) {
  const b = useBrief();
  const d = useFocusData();
  const { feed, run } = useFeed();
  const { ui, toast, undo } = useNeedsUi(run);
  const [tab, setTab] = useState<"today" | "tasks" | "goals">(() => (takePendingFocusAsks() ? "tasks" : "today"));
  const [scrollTo, setScrollTo] = useState<string | null>(null);
  const [filter, setFilter] = useState<TaskFilter>("need");
  const [pick, setPick] = useState<Pick>(null);
  const menu = useMenu();
  const openAsks = useCallback(() => { setSub(null); setTab("tasks"); setFilter("need"); setScrollTo(null); setTimeout(() => setScrollTo("asked"), 0); }, []);
  // The Pen count on the rail opens All tasks at Asked of you.
  useEffect(() => {
    const on = () => { if (takePendingFocusAsks()) openAsks(); };
    window.addEventListener(FOCUS_OPEN_ASKS_EVENT, on);
    return () => window.removeEventListener(FOCUS_OPEN_ASKS_EVENT, on);
  }, [openAsks]);
  const [sub, setSub] = useState<Sub>(null);
  const [turn, setTurn] = useState<"" | "turn-prev" | "turn-next" | "turn-in">("");

  const open = useCallback((view: "goal" | "edit" | "review" | "week", id?: string, opts?: { own?: boolean }) => {
    setSub({ view, id, own: opts?.own });
    document.querySelector(".fpage-shell")?.scrollTo?.(0, 0);
  }, []);
  const close = useCallback(() => { setSub(null); void d.reloadState(); void d.reloadGoals(); }, [d]);

  // Rail peek / nudge deep link: open one goal once its data is here.
  const [wanted, setWanted] = useState<string | null>(() => takePendingFocusGoal());
  useEffect(() => {
    const on = () => setWanted(takePendingFocusGoal());
    window.addEventListener(FOCUS_OPEN_GOAL_EVENT, on);
    return () => window.removeEventListener(FOCUS_OPEN_GOAL_EVENT, on);
  }, []);
  useEffect(() => {
    if (!wanted || !d.loaded) return;
    if (d.find(wanted)) { setTab("today"); open("goal", wanted); }
    setWanted(null);
  }, [wanted, d.loaded, d, open]);

  const onReview = useCallback(async (i: BriefItem, next: "complete" | "irrelevant" | "active") => {
    if (next !== "irrelevant") return void b.review(i, next);
    const t = itemTitle(i);
    const note = await askText(`Why is "${t}" irrelevant? Tomorrow's brief will use this to avoid similar items.`, "", i._review?.note || "", "Save");
    if (note) void b.review(i, "irrelevant", note);
  }, [b]);

  const step = async (dir: "prev" | "next") => {
    const next = dir === "prev" ? b.idx + 1 : b.idx - 1;
    if (turn || next < 0 || next >= b.dates.length) return;
    setTurn(dir === "prev" ? "turn-prev" : "turn-next");
    await new Promise((r) => setTimeout(r, 180));
    b.setIdx(next); setTurn("turn-in");
    setTimeout(() => setTurn(""), 240);
  };

  const g = sub?.view === "goal" && sub.id ? d.find(sub.id) : null;
  // People read goal names, never ids (G1, G7 → G3 → G1).
  const names = useMemo(() => goalNames(d.three, d.goals), [d.three, d.goals]);
  const named = useMemo(() => ({ ...b, brief: nameBrief(b.brief, names) }), [b, names]);
  // All tasks needs today's brief too: its Waiting On (promises Pen found) and which asks are in the plan.
  const latest = b.idx === 0 ? named.brief : null;
  const notes = latest ? pickWaiting(latest.sections).notes : null;
  const decisions = (latest ? pickDecisions(latest.sections).decisions : []).filter((i) => !i._review);
  const planIds = new Set(onePlan(latest ? pickPlan(latest.sections).priorities : [], feed.asks, latest && !latest.stale ? latest.date : todayKey())
    .flatMap((p) => (p.kind === "ask" ? [p.ask.id] : [])));
  // Need you: teammates' asks plus notices from apps and Papr (an ask's own notice is the ask, not counted twice).
  const notices = feed.needs.filter((n) => !n.mention);
  const reviewDue = useReviewDue(!!d.three.length);
  const newWeek = useNewWeek();
  const acts = goalActions(d, open, () => setTab("goals"));
  const week = !focusEnv.web || reviewDue
    ? <WeekBanner w={focusEnv.web ? null : newWeek} reviewDue={reviewDue} onPlay={() => (focusEnv.web ? open("review") : open("week", newWeek?.week))} /> : null;
  // Goal / week cards aren't counted: the count matches Pen's rail badge everywhere.
  const needCount = feed.asks.length + notices.length;
  // One order everywhere: live > late > today > Jev today > later > this week; priority goals first inside a tier.
  const labels = new Set(d.three.map((g) => goalLabel(d.three, g.id)).filter(Boolean));
  const askRank = (a: (typeof feed.asks)[number]) => ({ due: a.due, when: a.when, priority: !!a.goal && [...labels].some((l) => a.goal!.includes(String(l)) || String(l).includes(a.goal!)) });
  // Tasks lists, narrowed by the People / Apps dropdown. The tab badge and Today keep the full count.
  const nf = narrow(feed, pick);
  const nNotices = nf.needs.filter((n) => !n.mention);
  // Need you leads with one card: a blocker, else the most urgent ask (late first), else the first notice.
  const asksByDue = byRank(nf.asks, askRank);
  const blocker = nNotices.find((n) => n.urgent);
  const first = blocker ?? (asksByDue[0] ? askItem(asksByDue[0], nf) : nNotices[0]);
  const restAsks = { ...nf, asks: blocker ? asksByDue : asksByDue.filter((a) => a.id !== asksByDue[0]?.id) };
  const restNotices = nNotices.filter((n) => n.key !== first?.key);
  const said = pick ? 0 : notes?.items?.filter((i) => !i._review).length ?? 0;
  const waitCount = splitWaiting(nf.waiting).live.length + (nf.theirTurn?.length ?? 0) + said;
  // To do leaves out tasks already shown elsewhere: an ask, Waiting on, their turn, today's plan, a decision.
  const skip = [...feed.asks, ...(feed.theirTurn ?? []), ...feed.waiting].map((x) => x.title)
    .concat(latest ? pickPlan(latest.sections).priorities.map((p) => String(p.title ?? "")) : [], decisions.map((i) => String(i.title ?? ""))).filter(Boolean);
  const canPrev = b.idx < b.dates.length - 1, canNext = b.idx > 0;
  const peek = (i: number) => (b.dates[i] ? fmtDay(b.dates[i]) : "");

  return (
    <div className="fpage-shell" data-testid="focus-page">
      <main className={`fpage home${turn ? ` ${turn}` : ""}${sub?.view === "week" ? " is-wide" : ""}`}>
        <div className={`htop${sub ? " is-sub" : ""}`}>
          <div className={`hday${tab === "today" ? "" : " is-hidden"}`} aria-label="Brief day">
            <button className={`hday-btn${canPrev ? "" : " disabled"}`} aria-label="Previous day" title={canPrev ? peek(b.idx + 1) : ""} onClick={() => void step("prev")}><DayPrevIcon /></button>
            <span className="hday-label">{b.idx === 0 ? "Today" : peek(b.idx)}</span>
            <button className={`hday-btn${canNext ? "" : " disabled"}`} aria-label="Next day" title={canNext ? peek(b.idx - 1) : ""} onClick={() => void step("next")}><DayNextIcon /></button>
          </div>
          <div className="hseg" role="tablist" aria-label="Focus view">
            <button type="button" role="tab" className={tab === "today" ? "on" : ""} aria-selected={tab === "today"} onClick={() => setTab("today")}>Today</button>
            <button type="button" role="tab" className={tab === "tasks" ? "on" : ""} aria-selected={tab === "tasks"} onClick={() => { setTab("tasks"); void d.reloadTasks(); }}>
              Tasks <em title="Need you">{needCount || ""}</em>
            </button>
            <button type="button" role="tab" className={tab === "goals" ? "on" : ""} aria-selected={tab === "goals"} onClick={() => { setTab("goals"); void d.reloadTasks(); void d.reloadGoals(); }}>Goals</button>
          </div>
        </div>

        {sub?.view === "goal" && g ? (
          <div id="view-three"><GoalDetail g={g} three={d.three} tasks={d.tasks?.tasks ?? []} onClose={close}
            onEdit={(id) => open("edit", id)} onPromote={(id) => setSub({ view: "edit", promote: id })}
            onChanged={() => { void d.reloadTasks(); void d.reloadState(); }} /></div>
        ) : sub?.view === "edit" ? (
          <div id="view-three"><EditThree data={d.state} focusId={sub.id} promoteId={sub.promote} startOwn={sub.own} onSaved={d.setState} onClose={close} /></div>
        ) : sub?.view === "week" ? (
          <div id="view-week"><WeekStoryView initialWeek={sub.id} onClose={close} onChange={() => setSub({ view: "edit" })}
            three={d.three.map((g) => g.id)} onPromote={(id) => setSub({ view: "edit", promote: id })} /></div>
        ) : sub?.view === "review" && d.state?.three?.length ? (
          <div id="view-three"><WeekReview data={d.state} onClose={close} onChange={() => setSub({ view: "edit" })} onPromote={(id) => setSub({ view: "edit", promote: id })} onSaved={d.setState} /></div>
        ) : tab === "goals" ? (
          <GoalsView d={d} feed={feed} open={open} />
        ) : tab === "tasks" ? (
          <div id="view-tasks"><TasksView decisions={decisions} onReview={(i, n) => void onReview(i, n)} data={d.tasks} three={d.three} onChanged={() => void d.reloadTasks()} scrollTo={scrollTo}
            filter={filter} onFilter={setFilter} skip={skip} hasActs={!pick && acts.length > 0} asks={nf.asks.length + nNotices.length} waits={waitCount}
            pick={<PickFilter feed={feed} value={pick} onChange={setPick} />}
            asked={<>{first ? <NeedHero i={first} feed={nf} ui={ui} goal={goalFor(first, d.three)} menu={menu} /> : null}
              <AskedOfYou feed={restAsks} ui={ui} planIds={planIds} ranked />
              <AlsoNeeds title="From apps and Papr" extra={pick ? [] : acts} items={restNotices} feed={nf} ui={ui} goalOf={(i) => goalFor(i, d.three)} menu={menu} /></>}
            waiting={<WaitingSection feed={nf} ui={ui} notes={pick ? null : notes} onReview={(i, n) => void onReview(i, n)} />} /></div>
        ) : (
          <TodayView b={named} d={d} feed={feed} ui={ui} onReview={(i, n) => void onReview(i, n)} open={open} openAsks={openAsks} acts={acts} week={week}
            openUpdates={() => { setTab("tasks"); setFilter("need"); setPick(null); }} openGoals={() => setTab("goals")} />
        )}
      </main>
      {toast ? (
        <div className="hneed-toast" role="status"><span>{toast.text}</span>{toast.undo ? <button type="button" onClick={undo}>Undo</button> : null}</div>
      ) : null}
    </div>
  );
}
