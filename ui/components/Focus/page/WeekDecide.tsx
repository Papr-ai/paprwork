/**
 * The weekly goal review, as cards inside Week in review (one question per card, one tap each).
 * Built from the same prepared review as the old form (/api/focus/review):
 *   moved   a priority goal with no tracker numbers → "Did it move?" yes / no / not sure (saved as yours)
 *   stuck   no chat time, log mention or open task in 30 days → Close it / Keep
 *   fresh   a goal outside your priorities that took real time → Make it a priority / Let it go
 * Answers are saved with the review when you press "Keep these" on the last card.
 */
import type { PreparedReview, SelfReport } from "./focusApi";
import { hours } from "./fmt";

export type Decision =
  | { kind: "moved"; goalId: string; title: string; sub: string }
  | { kind: "stuck"; goalId: string; title: string; sub: string }
  | { kind: "fresh"; goalId: string; title: string; sub: string };

export type Answer = SelfReport | "close" | "keep" | "promote" | "letgo";

export function decisionsFrom(r: PreparedReview | null): Decision[] {
  if (!r || !r.due) return [];
  const moved = r.unmeasured.slice(0, 3).map((g): Decision => ({ kind: "moved", goalId: g.goalId, title: g.title,
    sub: g.hours7 >= 0.5 || g.done ? `${hours(g.hours7)} this week${g.done ? `, ${g.done} done` : ""}. No numbers track it, so you say.` : "No time or numbers on it this week." }));
  const stuck = r.stuck.slice(0, 2).map((g): Decision => ({ kind: "stuck", goalId: g.goalId, title: g.title, sub: g.why }));
  const fresh = r.fresh.slice(0, 1).map((g): Decision => ({ kind: "fresh", goalId: g.goalId, title: g.title, sub: `${hours(g.hours7)} went here this week, but it isn't one of your priorities.` }));
  return [...moved, ...stuck, ...fresh];
}

const ASK: Record<Decision["kind"], { kick: string; q: string; opts: [Answer, string][] }> = {
  moved: { kick: "Did it move?", q: "Did this goal move forward?", opts: [["yes", "Yes"], ["no", "No"], ["unsure", "Not sure"]] },
  stuck: { kick: "Gone quiet", q: "Still worth keeping?", opts: [["close", "Close it"], ["keep", "Keep"]] },
  fresh: { kick: "Something new", q: "Make it a priority?", opts: [["promote", "Make it a priority"], ["letgo", "Let it go"]] },
};

export function DecideScene({ d, answer, onAnswer }: { d: Decision; answer?: Answer; onAnswer: (a: Answer) => void }) {
  const a = ASK[d.kind];
  return (
    <section className="wks-scene">
      <p className="wks-kick" style={{ ["--i" as string]: 0 }}>{a.kick}</p>
      <h2 style={{ ["--i" as string]: 1 }}>{d.title}</h2>
      <p className="wks-sub" style={{ ["--i" as string]: 2 }}>{d.sub}</p>
      <p className="wks-q" style={{ ["--i" as string]: 3 }}>{a.q}</p>
      <footer className="wks-end" style={{ ["--i" as string]: 4 }}>
        {a.opts.map(([v, label], j) => (
          <button key={v} type="button" className={answer === v ? "wks-cta" : j === 0 && !answer ? "wks-cta is-soft" : "wks-ghost"} aria-pressed={answer === v} onClick={() => onAnswer(v)}>{label}</button>
        ))}
      </footer>
    </section>
  );
}
