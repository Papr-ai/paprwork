/**
 * Today: banners + hero, Monday review, then ONE plan (the brief's priorities with the asks Pen + Jev
 * placed today; Pen-is-blocked items pinned on top), Your three, Updates, the brief's other sections, Goals.
 * Asks not in the plan and Waiting on live in All tasks; Today links there.
 * "N need you" is the Needs you list, the same number as Pen's count (useNeedsYouCount).
 */
import { pickDecisions, pickWaiting, todayKey } from "./brief";
import { focusEnv } from "./focusApi";
import { BriefHero, LoadErrorBanner, OfflineLine, SampleBanner, StaleBanner } from "./BriefBanners";
import { BriefSection, type OnReview } from "./BriefCards";
import { YourThree } from "./YourThree";
import { ReviewBanner, useReviewDue } from "./WeekReview";
import { useNewWeek, WeekBanner } from "./WeekStory";
import { splitWaiting } from "./WaitingSection";
import { NeedHero, useMenu, type NeedsUi } from "./NeedsSection";
import { ArrowIcon } from "./icons";
import { GoalsEmpty, GoalsTree } from "./GoalsTree";
import { goalFor } from "./useNeedsUi";
import { onePlan, pickPlan, unplanned } from "./asks";
import { MoreAsks, PlanRest, PlanTop } from "./PlanSection";
import { ReadoutsDue } from "./Readouts";
import type { useBrief } from "./useBrief";
import type { FocusData } from "./useFocusData";
import type { FocusFeed } from "../focusBridge";

interface Props {
  b: ReturnType<typeof useBrief>; d: FocusData; feed: FocusFeed; ui: NeedsUi; onReview: OnReview;
  open: (view: "goal" | "edit" | "review" | "week", id?: string, opts?: { own?: boolean }) => void;
  openAsks: () => void;
  /** Updates live in Tasks → Need you; all goals on the Goals tab. Today links there. */
  openUpdates?: () => void; openGoals?: () => void;
}

export function TodayView({ b, d, feed, ui, onReview, open, openAsks, openUpdates = () => undefined, openGoals = () => undefined }: Props) {
  const menu = useMenu();
  const reviewDue = useReviewDue(!!d.three.length);
  const newWeek = useNewWeek();
  const today = b.idx === 0;
  const brief = b.brief;
  if (!brief && !b.error) return <p className="fpage-loading">Loading today&apos;s brief…</p>;
  // The brief's Waiting On moved to All tasks → You're waiting on. Past days keep it as written.
  // Waiting on and Decisions live in All tasks (Waiting on / To do), not as brief sections.
  const { sections: noWait } = today ? pickWaiting(pickDecisions(brief?.sections ?? []).sections) : { sections: brief?.sections ?? [] };
  const { priorities, sections } = pickPlan(noWait);
  const plan = onePlan(priorities, today ? feed.asks : [], brief?.date && !brief.stale ? brief.date : todayKey());
  // Pen can't go on until you act (an approval, a key): pinned above the plan.
  const blockers = today ? feed.needs.filter((n) => n.urgent) : [];
  // Notices that aren't asks (asks are ranked into the plan / All tasks) and aren't blockers.
  const updates = today ? feed.needs.filter((n) => !n.urgent && !n.mention) : [];
  const more = today ? unplanned(feed.asks, plan) : [];
  const hasThree = !!d.three.length;

  const goals = () => {
    if (!today || !d.goals) return null;
    if (d.goals.isEmpty) {
      // "What are you working toward?" would contradict the three shown above.
      if (hasThree) return null;
      return <GoalsEmpty onWrite={() => open("edit", undefined, { own: true })}
        onDraft={async () => { const s = await d.reloadState(); const ok = !!s?.three?.length; if (ok) open("edit"); return ok; }} />;
    }
    const tree = <GoalsTree data={d.goals} canOpen={(id) => !!d.find(id)} onOpen={(id) => open("goal", id)} onChanged={() => void d.reloadGoals()} />;
    // With Your three set, the full tree folds away under "All goals" so it never competes.
    return hasThree ? <details className="goals-all"><summary>All goals <em>{d.goals.goals.length}</em></summary>{tree}</details> : tree;
  };

  return (
    <div id="view-today">
      <header className="hero">
        {focusEnv.web ? null : <OfflineLine />}
        {b.error ? <LoadErrorBanner message={b.error} />
          : b.isSample ? <SampleBanner busy={b.generating} onGenerate={() => void b.generate()} />
          : brief?.stale && today ? <StaleBanner date={brief.date} busy={b.generating} onGenerate={() => void b.generate()} /> : null}
        {brief ? <BriefHero hero={brief.hero} live={today && !b.isSample ? { need: feed.asks.length + feed.needs.filter((n) => !n.mention).length, waiting: splitWaiting(feed.waiting).live.length + (feed.theirTurn?.length ?? 0), later: feed.later.length } : null} /> : null}
      </header>
      {today && !focusEnv.web ? <div id="week"><WeekBanner w={newWeek} onOpen={() => open("week", newWeek?.week)} /></div> : null}
      {today && reviewDue ? <div id="review"><ReviewBanner onOpen={() => open("review")} /></div> : null}
      {today && !b.isSample ? <ReadoutsDue /> : null}
      {blockers.map((i) => <NeedHero key={i.key} i={i} feed={feed} ui={ui} goal={goalFor(i, d.three)} menu={menu} />)}
      {plan[0] ? <PlanTop top={plan[0]} feed={feed} ui={ui} menu={menu} onReview={onReview} /> : null}
      <PlanRest rest={plan.slice(1)} feed={feed} ui={ui} onReview={onReview} />
      {today ? <MoreAsks asks={more} onOpen={openAsks} /> : null}
      {today ? <YourThree data={d.state} onOpen={(id) => open("goal", id)} onEdit={() => open("edit")} /> : null}
      {today && updates.length ? (
        <button type="button" className="hneed-note hplan-more" onClick={openUpdates}>
          <span><b>{updates.length} {updates.length === 1 ? "update" : "updates"} from apps and Papr</b> · {[...new Set(updates.map((u) => u.menu.source))].slice(0, 3).join(", ")}</span>
          <span className="t3link">Need you <ArrowIcon /></span>
        </button>
      ) : null}
      {today && d.three.length && d.goals && !d.goals.isEmpty ? (
        <button type="button" className="hneed-note hplan-more" onClick={openGoals}><span><b>All goals</b> · {d.goals.goals.length}</span><span className="t3link">Goals <ArrowIcon /></span></button>
      ) : <div id="goals">{goals()}</div>}
      {today && sections.length ? (
        <details className="hfold hbrief-more"><summary>More from your brief <em>{sections.map((s) => s.title).filter(Boolean).slice(0, 3).join(" · ")}</em></summary>
          <div id="sections">{sections.map((s) => <BriefSection key={`${s.type}-${s.title}`} s={s} onReview={onReview} />)}</div></details>
      ) : <div id="sections">{sections.map((s) => <BriefSection key={`${s.type}-${s.title}`} s={s} onReview={onReview} />)}</div>}
    </div>
  );
}
