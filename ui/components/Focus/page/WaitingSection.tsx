/**
 * Waiting on: what you asked others. One line each (who · what · due, state and their latest word);
 * click to open the thread right there: Reply, Nudge, Close, Open chat. Port of needs_wire.js Waiting.
 */
import { useState } from "react";
import type { FocusFeed, FeedWaiting } from "../focusBridge";
import type { NeedsUi } from "./NeedsSection";
import { ago } from "./fmt";
import { dueLabel } from "../../../../src/core/collab/promised";
import { type OnReview } from "./BriefCards";
import { itemTitle, type BriefItem, type Section } from "./brief";
import { openChat } from "./focusApi";
import { AgentIcon } from "./icons";
import { RowMenu } from "./RowMenu";
import { isQuiet, quietDays } from "../../../../src/core/collab/quiet";
import type { FeedAsk } from "./asks";
import { looksDone } from "../../../../src/core/collab/looksDone";
import { byRank } from "../../../../src/core/collab/rank";

const first = (n: string) => String(n || "").split(/\s+/)[0] || n;
const since = (iso?: string | null) => (iso ? (Date.now() - Date.parse(iso) < 60_000 ? "just now" : ago(iso)) : "");

function Row({ w, ui, open, setOpen, quiet }: { w: FeedWaiting; ui: NeedsUi; open: boolean; setOpen: (id: string | null) => void; quiet?: boolean }) {
  const [writing, setWriting] = useState(false);
  const name = first(w.toName), prog = w.state === "in_progress", busy = ui.busy === w.id;
  const due = w.promised ? ` · ${w.late ? "was due" : "due"} ${w.promised}` : w.due ? ` · due ${dueLabel(w.due)}` : "";
  const said = quiet ? `quiet ${quietDays(w)} days` : w.reply ? `${name}: “${w.reply}”` : !prog ? `asked ${since(w.at)} · no reply yet` : "";
  const nudged = !!w.nudgedAt && Date.now() - Date.parse(w.nudgedAt) < 6 * 3600e3;
  const text = ui.drafts[`w:${w.id}`] ?? "";
  const send = () => { const t = text.trim(); if (t) void ui.run(w.id, "followup", { itemId: w.id, kind: "reply", text: t }, () => { setWriting(false); ui.setDraft(`w:${w.id}`, ""); }); };
  return (
    <div className={`hwait-row${open || writing ? " is-open" : ""}`}>
      <div className="hwait-top">
      <button type="button" className="hwait-line" aria-expanded={open} onClick={() => { setOpen(open ? null : w.id); setWriting(false); }}>
        <span className="hwait-who" title={w.toEmail ? `${w.toName} · ${w.toEmail}` : w.toName}>{name}{w.toEmail ? <small>{w.toEmail}</small> : null}</span><b>{w.title}{due}{w.blocks ? <em className="hwait-blocks">blocks {w.blocks}</em> : null}{w.late ? <em className="hdue is-late">late</em> : null}</b>
        <span className={w.late ? "is-late" : ""}>{prog ? "In progress" : "Asked"}{said ? ` · ${said}` : ""}</span>
      </button>
      {/* One button (Nudge), the rest in "…". */}
      <div className="hwait-btns">
        <button type="button" className="hquiet" disabled={nudged || busy} title={nudged ? "Nudged in the last 6 hours" : `Check in with ${name}`}
          onClick={() => void ui.run(w.id, "followup", { itemId: w.id, kind: "nudge", name })}>{nudged ? "Nudged" : "Nudge"}</button>
        <RowMenu label={`More for ${name}`} acts={[
          { label: "Reply", sub: `Write to ${name}`, on: () => { setOpen(w.id); setWriting(true); } },
          ...(w.chatId ? [{ label: "Open chat", on: () => void ui.run(w.id, "chat", { chatId: w.chatId, title: w.chatTitle || "Chat" }) }] : []),
          { label: "Close", sub: `Tells ${name} you don't need it`, on: () => void ui.run(w.id, "followup", { itemId: w.id, kind: "close" }) },
        ]} />
      </div>
      </div>
      {open || writing ? (
        <div className="hwait-more">
          {w.reply ? <q className="hwait-q">{w.reply}<small>{name} · {since(w.replyAt)}</small></q> : null}
          {w.mine && (!w.replyAt || w.mine.at > w.replyAt) ? <q className="hwait-q is-mine">{w.mine.text}<small>You · {since(w.mine.at)}</small></q> : null}
          {ui.errors[w.id] ? <p className="hneed-err" role="alert">{ui.errors[w.id]}</p> : null}
          {writing ? (
            <>
              <label className="hdraft"><textarea rows={2} autoFocus placeholder={`Write to ${name}`} value={text} onChange={(e) => ui.setDraft(`w:${w.id}`, e.target.value)} /></label>
              <div className="t3btns">
                <button type="button" className="t3save" disabled={busy} onClick={send}>{busy ? "Sending…" : `Send to ${name}`}</button>
                <button type="button" className="t3cancel" onClick={() => setWriting(false)}>Cancel</button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Waiting on vs Gone quiet (no word in 2 weeks: folded, not counted). */
export function splitWaiting(all: FeedWaiting[], now = Date.now()) {
  const done = all.filter((w) => looksDone(w));
  const quiet = all.filter((w) => !done.includes(w) && isQuiet(w, now));
  const live = byRank(all.filter((w) => !done.includes(w) && !quiet.includes(w)), (w) => ({ due: w.due ?? w.promisedAt?.slice(0, 10) }));
  return { live, quiet, done };
}

/** Their latest word says it's finished: one tap closes them all. Not counted. */
function LooksDone({ items, ui }: { items: FeedWaiting[]; ui: NeedsUi }) {
  if (!items.length) return null;
  const close = (w: FeedWaiting) => void ui.run(w.id, "followup", { itemId: w.id, kind: "close" });
  return (
    <section className="hdone">
      <header><i className="hpen-mk"><AgentIcon /></i><b>Pen thinks {items.length === 1 ? "this one is" : `these ${items.length} are`} done</b><span>Not counted</span>
        <button type="button" className="hgo" onClick={() => items.forEach(close)}>{items.length === 1 ? "Close it" : "Close all"}</button></header>
      {items.map((w) => (
        <div key={w.id} className="hdone-row">
          <span className="hwait-who">{first(w.toName)}</span><b>{w.title}</b><em>“{w.reply}”</em>
          <button type="button" className="hquiet" onClick={() => close(w)}>Close</button>
        </div>
      ))}
    </section>
  );
}

/** An ask to you where you asked them something back: their move now. Open chat to keep going. */
function TheirTurn({ a, ui }: { a: FeedAsk; ui: NeedsUi }) {
  const name = first(a.fromName);
  return (
    <div className="hwait-row">
      <button type="button" className="hwait-line" onClick={() => void ui.run(a.key, "open", { key: a.key, chatId: a.chatId })}>
        <span className="hwait-who">{name}</span><b>{a.title}</b>
        <span>Your turn was: {a.reply ? `“${a.reply}”` : "a question back"} · waiting for {name}</span>
      </button>
    </div>
  );
}

/** A promise Pen found outside Papr (a meeting, chat, email). Track it = Pen drafts a real ask you approve. */
function Said({ i, onReview }: { i: BriefItem; onReview: OnReview }) {
  const what = i.message || itemTitle(i);
  const track = () => openChat(`Turn this into a tracked ask: "${what}". Use mention_person with the ask written to them in my voice (who it is, what they said they'd do, by when), so I can approve it.`);
  return (
    <div className="hwait-row hsaid">
      <div className="hwait-line"><b>{what}</b>{i.action ? <span>{i.action}</span> : null}</div>
      <div className="hwait-acts">
        <button type="button" className="t3link" onClick={track}>Track it</button>
        <button type="button" className="t3link" title="Tell Pen you're not waiting on this; tomorrow's brief learns from it" onClick={() => onReview(i, "irrelevant")}>Not waiting</button>
      </div>
    </div>
  );
}

/**
 * You're waiting on: what you asked teammates in Papr (live), then "They said they would": promises
 * Pen found outside Papr that aren't tracked yet. Track it turns one into a real ask.
 */
export function WaitingSection({ feed, ui, notes, onReview }: { feed: FocusFeed; ui: NeedsUi; notes?: Section | null; onReview: OnReview }) {
  const [open, setOpen] = useState<string | null>(null);
  const [showQuiet, setShowQuiet] = useState(false);
  const said = (notes?.items ?? []).filter((i) => !i._review);
  const { live, quiet, done } = splitWaiting(feed.waiting);
  const theirs = feed.theirTurn ?? [];
  if (!feed.waiting.length && !said.length && !theirs.length) return null;
  return (
    <section className="hsec hwait" id="waiting">
      {live.map((w) => <Row key={w.id} w={w} ui={ui} open={open === w.id} setOpen={setOpen} />)}
      {theirs.map((a) => <TheirTurn key={a.id} a={a} ui={ui} />)}
      <LooksDone items={done} ui={ui} />
      {quiet.length ? <>
        <button type="button" className="t3link hwait-notes hwait-quiet" aria-expanded={showQuiet} onClick={() => setShowQuiet(!showQuiet)}
          title="No word in 2 weeks. Not counted. Nudge or Close them.">Gone quiet {quiet.length} · {showQuiet ? "Hide" : "Show"}</button>
        {showQuiet ? quiet.map((w) => <Row key={w.id} w={w} ui={ui} open={open === w.id} setOpen={setOpen} quiet />) : null}
      </> : null}
      {said.length ? <><small className="hwait-notes">They said they would</small>{said.map((i) => <Said key={i._id} i={i} onReview={onReview} />)}</> : null}
    </section>
  );
}
