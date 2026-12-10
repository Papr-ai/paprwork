/**
 * Week in review player: last week as a short story, one idea per card, like Stories / Wrapped.
 * Plays itself (tap right = next, left = back, Space pauses, arrows step). The last card waits:
 * three moves for this week, then Keep them or Change one. Past weeks are one tap away in the strip.
 * Numbers count up and bars grow only on the card in view; reduced motion shows them settled.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { focusApi, type WeekMoment, type WeekStory as Story, type WeekSummary } from "./focusApi";
import { BackIcon } from "./icons";
import { WeekMaking } from "./WeekMaking";

const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const dur = (m: WeekMoment) => m.ms ?? 6000;

function CountUp({ to, dec = 0 }: { to: number; dec?: number }) {
  const [v, setV] = useState(reduced() ? to : 0);
  useEffect(() => {
    if (reduced()) { setV(to); return; }
    let raf = 0; const t0 = performance.now();
    const step = (t: number) => { const k = Math.min(1, (t - t0) / 1300); setV(to * (1 - Math.pow(1 - k, 3))); if (k < 1) raf = requestAnimationFrame(step); };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [to]);
  return <b>{v.toFixed(dec)}</b>;
}

function Scene({ m, last, onKeep, onChange }: { m: WeekMoment; last: boolean; onKeep: () => void; onChange: () => void }) {
  const max = Math.max(1, ...(m.bars ?? []).map((b) => b.value));
  return (
    <section className="wks-scene">
      <p className="wks-kick" style={{ ["--i" as string]: 0 }}>{m.kicker}</p>
      {m.value != null ? <div className="wks-num" style={{ ["--i" as string]: 1 }}><CountUp to={m.value} dec={m.decimals ?? 0} /><span>{m.unit}</span></div> : null}
      {m.kind === "cover" ? <h1 style={{ ["--i" as string]: 1 }}>{m.title}</h1> : <h2 style={{ ["--i" as string]: 2 }}>{m.title}</h2>}
      {m.sub ? <p className="wks-sub" style={{ ["--i" as string]: 3 }}>{m.sub}</p> : null}
      {m.bars ? (
        <div className="wks-bars" style={{ ["--i" as string]: 4 }} aria-label="Hours per day">
          {m.bars.map((b, j) => (
            <div key={j} className={b.peak ? "pk" : ""} title={`${b.value}h`}>
              <i style={{ ["--h" as string]: `${Math.max(3, (b.value / max) * 100)}%`, ["--j" as string]: j }} /><em>{b.label}</em>
            </div>
          ))}
        </div>
      ) : null}
      {m.items?.length ? <ul className="wks-items" style={{ ["--i" as string]: 4 }}>{m.items.map((t, j) => <li key={j} style={{ ["--j" as string]: j }}>{t}</li>)}</ul> : null}
      {m.moves ? (
        <>
          <ol className="wks-moves" style={{ ["--i" as string]: 3 }}>
            {m.moves.map((x, j) => <li key={j} style={{ ["--j" as string]: j }}><small>{x.goal}</small><b>{x.move}</b></li>)}
          </ol>
          {last ? (
            <footer className="wks-end" style={{ ["--i" as string]: 4 }}>
              <button type="button" className="wks-cta" onClick={onKeep}>Keep these</button>
              <button type="button" className="wks-ghost" onClick={onChange}>Change one</button>
            </footer>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

interface Props { onClose: () => void; onChange: () => void; initialWeek?: string }

export function WeekStoryView({ onClose, onChange, initialWeek }: Props) {
  const [weeks, setWeeks] = useState<WeekSummary[] | null>(null);
  const [week, setWeek] = useState<string | null>(initialWeek ?? null);
  const [story, setStory] = useState<Story | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [making, setMaking] = useState<string[]>([]);
  const [load, setLoad] = useState(0);
  const timer = useRef(0);

  useEffect(() => {
    let live = true;
    setBusy(true);
    focusApi.weeks(load === 0).then((r) => {
      if (!live) return;
      const inProgress = (r.progress ?? []).map((x) => x.week);
      setMaking(inProgress);
      setWeeks(r.weeks);
      // Open the newest week; while it's still being made, show it developing.
      setWeek((w) => w ?? inProgress[0] ?? r.weeks[0]?.week ?? null);
    }).catch((e: Error) => live && setErr(e.message)).finally(() => live && setBusy(false));
    return () => { live = false; };
  }, [load]);
  const ready = useCallback(() => { setMaking([]); setLoad((n) => n + 1); }, []);
  const developing = !!week && making.includes(week);
  useEffect(() => {
    if (!week || developing) return;
    let live = true;
    setStory(null); setI(0); setPaused(false);
    focusApi.week(week).then((s) => { if (live) { setStory(s); void focusApi.weekSeen(week).catch(() => undefined); } }).catch((e: Error) => live && setErr(e.message));
    return () => { live = false; };
  }, [week, developing, load]);
  // Preload every card's picture so moving between cards never flashes.
  useEffect(() => {
    if (!story || !week) return;
    (story.arts ?? []).forEach((a, k) => { if (a) { const im = new Image(); im.src = focusApi.weekArtUrl(week, k); } });
  }, [story, week]);

  const n = story?.moments.length ?? 0;
  const go = useCallback((k: number) => { setI(Math.max(0, Math.min(n - 1, k))); setPaused(false); }, [n]);
  useEffect(() => {
    window.clearTimeout(timer.current);
    if (!story || paused || i >= n - 1) return;
    timer.current = window.setTimeout(() => go(i + 1), dur(story.moments[i]));
    return () => window.clearTimeout(timer.current);
  }, [story, i, paused, n, go]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input,textarea")) return;
      if (e.key === "ArrowRight") go(i + 1); else if (e.key === "ArrowLeft") go(i - 1);
      else if (e.key === " ") { e.preventDefault(); setPaused((p) => !p); } else if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [i, go, onClose]);

  const regenerate = async () => {
    if (!week) return;
    setBusy(true); setErr(null);
    try { setStory(await focusApi.generateWeek(week, true)); setI(0); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  const m = story?.moments[i];
  const art = week && story?.arts?.[i] ? focusApi.weekArtUrl(week, i) : null;
  return (
    <div className="wks-wrap" data-testid="week-story">
      <header className="wks-head">
        <button type="button" className="t3back" onClick={onClose}><BackIcon />Focus</button>
        <nav className="wks-weeks" aria-label="Past weeks">
          {(weeks ?? []).slice(0, 8).map((w) => (
            <button key={w.week} type="button" className={w.week === week ? "on" : ""} aria-pressed={w.week === week} onClick={() => setWeek(w.week)}>
              {w.range}{w.seen || making.includes(w.week) ? null : <i aria-label="new" />}
            </button>
          ))}
        </nav>
      </header>
      {developing ? <WeekMaking week={week} onReady={ready} />
        : !weeks || (!story && !err) ? <p className="fpage-loading">Loading…</p>
        : err && !story ? <p className="fpage-loading">{err}</p>
        : !weeks.length ? <p className="fpage-loading">Your first week in review arrives next Monday.</p>
        : m && story ? (
          <div className="wks-stage" style={art ? { ["--art" as string]: `url("${art}")` } : undefined}>
            <div className={`wks is-${m.kind}${paused ? " paused" : ""}${art ? " has-art" : ""}`}>
              <div className="wks-shade" />
              <div className="wks-bar">{story.moments.map((x, j) => <i key={j} className={j < i ? "done" : j === i ? "now" : ""} style={{ ["--d" as string]: `${dur(x)}ms` }}><b /></i>)}</div>
              <div className="wks-top">
                <b>Week in review</b><small>{story.range}</small>
                <button type="button" className="wks-pause" aria-label={paused ? "Play" : "Pause"} onClick={() => setPaused((p) => !p)}>{paused ? "▶" : "❚❚"}</button>
              </div>
              <button type="button" className="wks-tap prev" aria-label="Back" onClick={() => go(i - 1)} />
              {i < n - 1 ? <button type="button" className="wks-tap next" aria-label="Next" onClick={() => go(i + 1)} /> : null}
              <Scene key={`${story.week}-${i}`} m={m} last={i === n - 1} onKeep={onClose} onChange={onChange} />
            </div>
            <p className="wks-foot">
              <span>{story.share.headline}</span>
              <button type="button" className="wks-link" disabled={busy} onClick={() => void regenerate()}>{busy ? "Rewriting…" : "Rewrite this week"}</button>
            </p>
          </div>
        ) : null}
    </div>
  );
}

/** Focus Today: last week's story is ready (unplayed). */
export function useNewWeek(): WeekSummary | null {
  const [w, setW] = useState<WeekSummary | null>(null);
  useEffect(() => {
    let live = true;
    focusApi.weeks(false).then((r) => live && setW(r.weeks[0] && !r.weeks[0].seen ? r.weeks[0] : null)).catch(() => undefined);
    return () => { live = false; };
  }, []);
  return w;
}

/** The one Week in review banner: Play the story when a new week is ready (Review goals next to it when the
 *  weekly review is due too), Start review when only the review is due, else your past weeks. */
/** The one Week in review banner, as before: the orb, Play opens the animated story. When the weekly
 *  goal review is due too, "Review goals" sits beside Play (one banner, not two). */
export function WeekBanner({ w, reviewDue, onPlay, onReview }: { w: WeekSummary | null; reviewDue?: boolean; onPlay: () => void; onReview: () => void }) {
  return (
    <div role="button" tabIndex={0} className="wks-banner" onClick={onPlay} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPlay(); } }}>
      <span className="wks-dot" aria-hidden="true" />
      <span><b>Week in review</b><small>{w ? `${w.range} · ${w.headline}` : reviewDue ? "Your weeks as short stories · goal review due" : "Your weeks, as short stories"}</small></span>
      {reviewDue ? <button type="button" className="wks-also" onClick={(e) => { e.stopPropagation(); onReview(); }}>Review goals</button> : null}
      <em>Play</em>
    </div>
  );
}
