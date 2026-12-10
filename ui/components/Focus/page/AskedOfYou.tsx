/**
 * Asked of you: every open ask from a teammate, in Pen + Jev's order (in today's plan first, then
 * now → this week → FYI, then ones Pen is still checking). Each row: who, what, when + goal chips,
 * Pen's one-line why and draft reply; Reply opens the card, Done closes it, Not now = Later.
 */
import { useState } from "react";
import { focusEnv } from "./focusApi";
import { AgentIcon } from "./icons";
import { Pill, type NeedsUi } from "./NeedsSection";
import type { FocusFeed } from "../focusBridge";
import { WHEN_LABEL, type FeedAsk } from "./asks";
import { groupByTopic, type AskGroup } from "../../../../src/core/collab/askGroups";
import { DueChip } from "./DueChip";
import { RowMenu } from "./RowMenu";
import { dueRank } from "../../../../src/core/collab/dueTag";

function Ask({ a, feed, ui, inPlan }: { a: FeedAsk; feed: FocusFeed; ui: NeedsUi; inPlan: boolean }) {
  const [open, setOpen] = useState(false);
  const notice = feed.needs.some((n) => n.key === a.key);
  const busy = ui.busy === a.key;
  const late = dueRank(a.due) < 0;
  const tag = inPlan ? "In today's plan" : late ? "" : a.when ? WHEN_LABEL[a.when] : "Pen is checking";
  return (
    <article className={`hcard hask${open ? " is-open" : ""}${a.when === "now" ? " is-urgent" : ""}`}>
      <div className="hcard-t" role="button" tabIndex={0} aria-expanded={open}
        onClick={(e) => { if (!(e.target as HTMLElement).closest("button, a, textarea")) setOpen(!open); }}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen(!open); } }}>
        <span className="hcard-meta">{tag ? <b className={`hask-when is-${a.when ?? "new"}`}>{tag}</b> : null}<Pill name={a.fromName} feed={feed} /><DueChip due={a.due} from={`${a.fromName} asked`} />
          {a.took ? <span>you&apos;re on it</span> : null}{a.goal ? <em className="hchip" title={`Moves ${a.goal}`}>{a.goal}</em> : null}</span>
        <h5>{a.title}</h5>
        {a.why ? <p className="hcard-body">{a.why}</p> : null}
        {a.draft && !a.took ? <p className="hpen"><i className="hpen-mk"><AgentIcon /></i><span>Reply drafted: “{a.draft}”</span></p> : null}
        {open && a.text && a.text !== a.title ? <p className="hcard-body">{a.text}</p> : null}
        {open && a.findings ? <p className="hcard-body"><b>Pen checked:</b> {a.findings}</p> : null}
        {ui.errors[a.key] ? <p className="hneed-err" role="alert">{ui.errors[a.key]}</p> : null}
      </div>
      <div className="hcard-a">
        <button type="button" className="hgo" onClick={() => void ui.run(a.key, "open", { key: a.key, chatId: a.chatId })}>Reply</button>
        {focusEnv.web ? (a.took ? <button type="button" className="hquiet" disabled={busy} onClick={() => void ui.run(a.key, "answer", { itemId: a.id, status: "done" })}>Done</button> : null) : (
          <RowMenu label="More for this ask" acts={[
            ...(a.took ? [{ label: "Done", sub: `Tells ${a.fromName.split(" ")[0]} it's finished`, disabled: busy, on: () => void ui.run(a.key, "answer", { itemId: a.id, status: "done" }) }] : []),
            ...(notice ? [{ label: "Later", sub: "Back tomorrow 9am", on: () => void ui.run(a.key, "later", { key: a.key }) }] : []),
            { label: "Can't do it", sub: `Tells ${a.fromName.split(" ")[0]}`, disabled: busy, on: () => void ui.run(a.key, "answer", { itemId: a.id, status: "dismissed" }) },
          ]} />
        )}
      </div>
    </article>
  );
}

/** Jev's topic with 2+ asks: the top one, then "Show all N" (the rest are the same kind of thing). */
function Group({ g, feed, ui, planIds }: { g: AskGroup<FeedAsk>; feed: FocusFeed; ui: NeedsUi; planIds: Set<string> }) {
  const [all, setAll] = useState(false);
  const [top, ...rest] = g.items;
  const row = (a: FeedAsk) => <Ask key={a.id} a={a} feed={feed} ui={ui} inPlan={planIds.has(a.id)} />;
  if (!g.topic || !rest.length) return <>{g.items.map(row)}</>;
  return (
    <div className="hgroup">
      <small className="hgroup-name" title="Grouped by Jev">{g.name} <em>{g.items.length}</em></small>
      {row(top)}
      {all ? rest.map(row) : null}
      <button type="button" className="t3link hneed-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show less" : `Show all ${g.items.length}`}</button>
    </div>
  );
}

export function AskedOfYou({ feed, ui, planIds, ranked }: { feed: FocusFeed; ui: NeedsUi; planIds: Set<string>; ranked?: boolean }) {
  if (!feed.asks.length) return null;
  return (
    <section className="hsec halso" id="asked"><h4>Asked of you <em>{feed.asks.length}</em></h4>
      {/* A real date sets the order (late, then soonest); undated keep Pen + Jev's order. Then Jev's topics fold. */}
      {groupByTopic(ranked ? feed.asks : [...feed.asks].sort((x, y) => dueRank(x.due) - dueRank(y.due))).map((g, i) => <Group key={g.topic ?? g.items[0].id ?? i} g={g} feed={feed} ui={ui} planIds={planIds} />)}
    </section>
  );
}
