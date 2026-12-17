/**
 * Today: banners + hero, Monday review, then ONE plan (the brief's priorities with the asks Pen + Jev
 * placed today; Pen-is-blocked items pinned on top), goal work that needs you, Updates (a line), the brief folded.
 * Goals live on the Goals tab; the week in review shows here only as one card when it's ready.
 * Asks not in the plan and Waiting on live in All tasks; Today links there.
 * "N need you" is the Needs you list, the same number as Pen's count (useNeedsYouCount).
 */
import { pickDecisions, pickWaiting, todayKey } from "./brief";
import { focusEnv } from "./focusApi";
import { BriefHero, LoadErrorBanner, OfflineLine, SampleBanner, StaleBanner } from "./BriefBanners";
import { BriefSection, type OnReview } from "./BriefCards";
import type { ReactNode } from "react";
import type { GoalAct } from "./GoalActions";
import { splitWaiting } from "./WaitingSection";
import { NeedHero, useMenu, type NeedsUi } from "./NeedsSection";
import { ArrowIcon } from "./icons";
import { goalFor } from "./useNeedsUi";
import { onePlan, pickPlan, unplanned } from "./asks";
import { PlanRest, PlanTop } from "./PlanSection";
import { ReadoutsDue } from "./Readouts";
import { ClearDay } from "./ClearDay";
import type { useBrief } from "./useBrief";
import type { FocusData } from "./useFocusData";
import type { FocusFeed } from "../focusBridge";

interface Props {
  b: ReturnType<typeof useBrief>; d: FocusData; feed: FocusFeed; ui: NeedsUi; onReview: OnReview;
  open: (view: "goal" | "edit" | "review" | "week", id?: string, opts?: { own?: boolean }) => void;
  openAsks: () => void;
  /** Updates live in Tasks → Need you; all goals on the Goals tab. Today links there. */
  openUpdates?: () => void; openGoals?: () => void;
  /** Goal / week-in-review work that needs you (confirm goals, review proposed, the week). */
  acts?: GoalAct[];
  /** The one Week in review banner, on top of Do this first. */
  week?: ReactNode;
}

export function TodayView({ b, d, feed, ui, onReview, openAsks, openGoals, acts = [], week = null }: Props) {
  const menu = useMenu();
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
  // Today and nothing needs you: say so instead of leaving the page blank under the hero.
  const clear = today && !b.isSample && !b.error && !blockers.length && !plan.length && !(more.length + updates.length + acts.length);


  return (
    <div id="view-today">
      <header className="hero">
        {focusEnv.web ? null : <OfflineLine />}
        {b.error ? <LoadErrorBanner message={b.error} />
          : b.isSample ? <SampleBanner busy={b.generating} onGenerate={() => void b.generate()} />
          : brief?.stale && today ? <StaleBanner date={brief.date} busy={b.generating} onGenerate={() => void b.generate()} /> : null}
        {brief ? <BriefHero hero={brief.hero} live={today && !b.isSample ? { need: feed.asks.length + feed.needs.filter((n) => !n.mention).length, waiting: splitWaiting(feed.waiting).live.length + (feed.theirTurn?.length ?? 0), later: feed.later.length } : null} /> : null}
      </header>
      {today && !b.isSample ? week : null}
      {today && !b.isSample ? <ReadoutsDue /> : null}
      {blockers.map((i) => <NeedHero key={i.key} i={i} feed={feed} ui={ui} goal={goalFor(i, d.three)} menu={menu} />)}
      {plan[0] ? <PlanTop top={plan[0]} feed={feed} ui={ui} menu={menu} onReview={onReview} /> : null}
      <PlanRest rest={plan.slice(1)} feed={feed} ui={ui} onReview={onReview} />
      {clear ? <ClearDay waiting={splitWaiting(feed.waiting).live.length + (feed.theirTurn?.length ?? 0)} openGoals={openGoals} /> : null}
      {today && more.length + updates.length + acts.length ? (
        // Everything else that needs you, one line: asks from people not in today's plan, and items from apps and Papr.
        <button type="button" className="hneed-note hplan-more" onClick={openAsks}>
          <span><b>{more.length + updates.length + acts.length} more need you</b> · {[more.length ? `${more.length} from people` : "", updates.length + acts.length ? `${updates.length + acts.length} from apps and Papr` : ""].filter(Boolean).join(" · ")}</span>
          <span className="t3link">Need you <ArrowIcon /></span>
        </button>
      ) : null}
      {today && sections.length ? (
        <details className="hfold hbrief-more"><summary>More from your brief <em>{sections.map((s) => s.title).filter(Boolean).slice(0, 3).join(" · ")}</em></summary>
          <div id="sections">{sections.map((s) => <BriefSection key={`${s.type}-${s.title}`} s={s} onReview={onReview} />)}</div></details>
      ) : <div id="sections">{sections.map((s) => <BriefSection key={`${s.type}-${s.title}`} s={s} onReview={onReview} />)}</div>}
    </div>
  );
}
