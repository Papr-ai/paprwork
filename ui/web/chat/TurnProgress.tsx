/**
 * A turn Pen is still on: what it's doing now, what it has made so far, the app once it has one,
 * and its question as buttons when it calls ask_user. Fields come from memory's run progress
 * (services/agent_runs/progress.py), the same record the /build page and the Claude card draw.
 */
import { useState } from "react";
import type { Run } from "./chatApi";

const WORD: Record<string, [string, string]> = {
  brief: ["plan", "plans"], data: ["data step", "data steps"], screen: ["screen change", "screen changes"],
  backend: ["backend step", "backend steps"], job: ["automation", "automations"], check: ["check", "checks"],
};

export function TurnProgress({ run, onAnswer, disabled }: { run: Omit<Run, "chatId">; onAnswer: (a: string) => void; disabled?: boolean }) {
  const [own, setOwn] = useState("");
  const p = run.progress ?? {};
  const ask = run.status === "needs_input" ? p.ask : null;

  if (run.status === "needs_input") {
    return (
      <div className="wchat__ask">
        {ask ? <>
          <p className="wchat__ask-q">{ask.question}</p>
          <div className="wchat__chips">
            {ask.options.map((o, i) => (
              <button key={o} disabled={disabled} className={i === ask.recommended ? "is-rec" : ""} onClick={() => onAnswer(o)}>{o}</button>
            ))}
          </div>
        </> : <p className="wchat__ask-q">{run.message || "Pen needs more information."}</p>}
        <form onSubmit={(e) => { e.preventDefault(); if (own.trim()) onAnswer(own.trim()); }}>
          <input value={own} onChange={(e) => setOwn(e.target.value)} placeholder="Or answer in your own words" aria-label="Your answer" />
        </form>
      </div>
    );
  }

  const counts: Record<string, number> = {};
  for (const it of p.items ?? []) counts[it.kind] = (counts[it.kind] ?? 0) + 1;
  const tally = Object.entries(counts).map(([k, n]) => `${n} ${(WORD[k] ?? [k, k])[n === 1 ? 0 : 1]}`);
  const plan = p.plan ?? [];
  const doneSteps = plan.filter((s) => ["completed", "complete", "done", "skipped"].includes(String(s.status))).length;

  return (
    <div className="wchat__prog" aria-live="polite">
      <div className="wchat__prog-now">
        <span className="wchat__dot is-run" />
        <span>{p.say || p.doing || (p.helper?.name ? `${p.helper.name} is working` : "Pen is working")}</span>
      </div>
      {(tally.length > 0 || plan.length > 0) && (
        <div className="wchat__prog-meta">
          {plan.length > 0 && <span>{doneSteps}/{plan.length} steps</span>}
          {tally.map((t) => <span key={t}>{t}</span>)}
        </div>
      )}
      {p.app?.url && <a className="wchat__prog-app" href={p.app.url} target="_blank" rel="noopener noreferrer">{p.app.title || "Open the app"}</a>}
    </div>
  );
}
