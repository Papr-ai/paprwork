/**
 * The weekly review (weekly by default; every 2 weeks, monthly or off). Pen brings the numbers, you decide:
 * what moved, what it changed ("Did it work?"), what's stuck, what's new. Goals with no tracker numbers
 * are asked, never scored. Nothing to review → "Skip this week". Prepared by /api/focus/review.
 */
import { useEffect, useState } from "react";
import { focusApi, openChat, type FocusState, type PreparedReview, type SelfReport } from "./focusApi";
import { hours } from "./fmt";
import { ArrowIcon, BackIcon } from "./icons";
import { picksFrom } from "./EditThree";
import { readoutLine, VERDICT } from "./Readouts";
import { Cadence, reviewChatPrompt, Stuck } from "./WeekReviewParts";

const TARGET = 70;

/** Is a review due? Asked once per Focus load and after a review is saved. */
export function useReviewDue(hasThree: boolean): boolean {
  const [due, setDue] = useState(false);
  useEffect(() => {
    if (!hasThree) return;
    let live = true;
    const load = () => void focusApi.weekReview().then((r) => live && setDue(!!r.due)).catch(() => undefined);
    load();
    const on = (e: Event) => { if ((e as CustomEvent).detail?.type === "focus:changed") load(); };
    window.addEventListener("gateway-broadcast", on);
    return () => { live = false; window.removeEventListener("gateway-broadcast", on); };
  }, [hasThree]);
  return due;
}

export function ReviewBanner({ onOpen }: { onOpen: () => void }) {
  return (
    <button type="button" className="wrbanner" onClick={onOpen}>
      <span>Your weekly review is ready</span><b>5 min</b><ArrowIcon />
    </button>
  );
}

interface Props { data: FocusState; onClose: () => void; onChange: () => void; onPromote: (id: string) => void; onSaved: (s: FocusState) => void }

export function WeekReview({ data, onClose, onChange, onPromote, onSaved }: Props) {
  const [r, setR] = useState<PreparedReview | null>(null);
  const [anyway, setAnyway] = useState(false);
  const [said, setSaid] = useState<Record<string, SelfReport>>({});
  const [closed, setClosed] = useState<string[]>([]);
  const [letGo, setLetGo] = useState<string[]>([]);
  useEffect(() => { void focusApi.weekReview().then(setR).catch(() => setR(null)); }, []);
  const pct = data.alignedPct;
  const finish = async (skipped = false) => {
    await focusApi.finishReview({ kept: data.three.map((g) => g.id), closed, selfReports: said, skipped }).catch(() => undefined);
  };
  const keep = async () => {
    await finish();
    try { onSaved(await focusApi.saveThree(picksFrom(data.three))); } catch { /* next load retries */ }
    onClose();
  };
  const head = (
    <>
      <button type="button" className="t3back" onClick={onClose}><BackIcon />Focus</button>
      <p className="hero-date">Weekly review{r?.lastOn ? ` · since ${new Date(`${r.lastOn}T12:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : ""}</p>
    </>
  );
  if (!r) return <div className="t3wrap wr">{head}<p className="fpage-loading">Pen is pulling this week&apos;s numbers…</p></div>;
  if (r.quiet && !anyway) {
    return (
      <div className="t3wrap wr">{head}
        <h2 className="hero-title">Nothing moved, got stuck, or came up since your last review.</h2>
        <p className="t3sub">Skip this week? Your three stay as they are.</p>
        <footer className="t3foot">
          <button type="button" className="hfocus-primary" onClick={() => void finish(true).then(onClose)}>Skip this week</button>
          <button type="button" className="hfocus-ghost" onClick={() => setAnyway(true)}>Review anyway</button>
        </footer>
        <Cadence r={r} onChange={setR} />
      </div>
    );
  }
  const fresh = r.fresh.filter((f) => !letGo.includes(f.goalId));
  return (
    <div className="t3wrap wr">{head}
      <h2 className="hero-title">{pct == null ? "Here's where your time went." : `${pct}% of this week's chat time went to your priority goals.`}</h2>
      {pct == null ? null : <><div className="wrbar"><i style={{ width: `${Math.min(100, pct)}%` }} /><b style={{ left: `${TARGET}%` }} title="Your target" /></div>
        <p className="t3sub">Your target is {TARGET}%.</p></>}

      <h4 className="wrq">What moved</h4>
      <section className="wrlist">
        {data.three.map((g) => {
          const m = r.moved.find((x) => x.goalId === g.id);
          const bits = [`${hours(g.signals?.hours7)} in chats`, m?.done ? `${m.done} done` : ""].filter(Boolean).join(" · ");
          return <div key={g.id} className="wrrow"><b>{g.title}</b><span>{bits}</span><em className={`wrpill is-${m ? "on" : "off"}`}>{m ? "Moved" : "No time"}</em></div>;
        })}
      </section>

      {r.results.length ? <><h4 className="wrq">Did it work?</h4>
        <ul className="wrlist wrresults">{r.results.map((x) => <li key={x.key} className={`wrrow readout is-${x.verdict}`}><b>{readoutLine(x)}</b><em className="wrpill">{VERDICT[x.verdict ?? "no_data"]}</em></li>)}</ul></> : null}

      {r.unmeasured.length ? <><h4 className="wrq">Did these move?</h4>
        <p className="t3sub wrnote">No tracker numbers for these, so Pen won&apos;t guess. Your answer is saved as yours.</p>
        <section className="wrlist">{r.unmeasured.map((u) => (
          <div key={u.goalId} className="wrrow wrask"><b>{u.title}</b>
            <nav>{(["yes", "no", "unsure"] as const).map((v) => (
              <button key={v} type="button" className={`wrchip${said[u.goalId] === v ? " on" : ""}`} onClick={() => setSaid((s) => ({ ...s, [u.goalId]: v }))}>
                {v === "yes" ? "Yes" : v === "no" ? "No" : "Not sure"}</button>))}</nav>
          </div>))}
        </section></> : null}

      <Stuck items={r.stuck} closed={closed} onClosed={(id) => setClosed((c) => [...c, id])} />

      {fresh.map((f) => (
        <section key={f.goalId} className="wrdrift"><b>{hours(f.hours7)} went to {f.title}.</b>
          <p>It isn&apos;t one of your priority goals. Make it one, or let it go this week?</p>
          <nav><button type="button" className="t3link" onClick={() => void finish().then(() => onPromote(f.goalId))}>Make it one of three</button>
            <button type="button" className="t3link quiet" onClick={() => setLetGo((l) => [...l, f.goalId])}>Let it go</button></nav>
        </section>
      ))}

      <button type="button" className="t3link wrtalk" onClick={() => openChat(reviewChatPrompt(data, r, said))}>Talk it through with Pen <ArrowIcon /></button>
      <h4 className="wrq">Still the right three?</h4>
      <footer className="t3foot">
        <button type="button" className="hfocus-primary" onClick={() => void keep()}>Keep all three</button>
        <button type="button" className="hfocus-ghost" onClick={() => void finish().then(onChange)}>Change one</button>
      </footer>
      <Cadence r={r} onChange={setR} />
    </div>
  );
}
