/** Weekly review pieces: stuck goals (close / keep), how often (+ the one-time calendar offer), the chat prompt. */
import { useState } from "react";
import { focusApi, openChat, type FocusState, type PreparedReview, type SelfReport } from "./focusApi";
import { hours } from "./fmt";

export function Stuck({ items, closed, onClosed }: { items: PreparedReview["stuck"]; closed: string[]; onClosed: (id: string) => void }) {
  const [kept, setKept] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const open = items.filter((s) => !closed.includes(s.goalId) && !kept.includes(s.goalId));
  if (!items.length) return null;
  const close = async (id: string) => {
    try {
      await focusApi.patchGoal(id, { status: "dropped", outcome: "Closed in the weekly review: no activity in 30 days" });
      onClosed(id);
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <>
      <h4 className="wrq">Stuck</h4>
      {open.length ? (
        <section className="wrlist">{open.map((s) => (
          <div key={s.goalId} className="wrrow wrask"><b>{s.title}</b><span>{s.why}</span>
            <nav><button type="button" className="wrchip" onClick={() => void close(s.goalId)}>Close it</button>
              <button type="button" className="wrchip" onClick={() => setKept((k) => [...k, s.goalId])}>Keep</button></nav>
          </div>))}
        </section>
      ) : <p className="t3sub wrnote">Done: {closed.length} closed, {kept.length} kept.</p>}
      {err ? <p className="t3sub wrnote">Couldn&apos;t close it: {err}</p> : null}
    </>
  );
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const EVERY = { weekly: "Every week", biweekly: "Every 2 weeks", monthly: "Every month", off: "Off" } as const;

/** How often + which day, and once: "Add it to my calendar?" (Pen drafts the invite; you approve it in chat). */
export function Cadence({ r, onChange }: { r: PreparedReview; onChange: (r: PreparedReview) => void }) {
  const save = async (body: { cadence?: string; day?: number; calendar?: string }) => {
    try { await focusApi.reviewSettings(body); onChange({ ...r, ...body } as PreparedReview); } catch { /* keep the page */ }
  };
  const calendar = () => {
    void save({ calendar: "added" });
    openChat(`Add a recurring 15-minute "Focus review" to my calendar: ${EVERY[r.cadence === "off" ? "weekly" : r.cadence].toLowerCase()} on ${DAYS[r.day]} at 9:00 my time. Show me the invite before you create it.`);
  };
  return (
    <footer className="wrcadence">
      <label>Review
        <select value={r.cadence} onChange={(e) => void save({ cadence: e.target.value })}>
          {Object.entries(EVERY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
      {r.cadence === "off" ? null : (
        <label>on
          <select value={r.day} onChange={(e) => void save({ day: Number(e.target.value) })}>
            {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
          </select>
        </label>
      )}
      {r.cadence !== "off" && !r.calendar ? (
        <span className="wrcal">Put it on your calendar?
          <button type="button" className="t3link" onClick={calendar}>Add it</button>
          <button type="button" className="t3link quiet" onClick={() => void save({ calendar: "declined" })}>No thanks</button>
        </span>
      ) : null}
    </footer>
  );
}

/** "Talk it through": the review, loaded into a Pen chat. Numbers as measured; your answers marked as yours. */
export function reviewChatPrompt(data: FocusState, r: PreparedReview, said: Record<string, SelfReport>): string {
  const lines = ["Let's do my weekly Focus review. Here is what Focus measured; don't add numbers it doesn't have.", "", "My three:"];
  for (const g of data.three) {
    const m = r.moved.find((x) => x.goalId === g.id);
    const you = said[g.id] ? ` (I said it moved: ${said[g.id] === "unsure" ? "not sure" : said[g.id]})` : "";
    lines.push(`- ${g.title}: ${hours(g.signals?.hours7)} in chats${m?.done ? `, ${m.done} brief items done` : ""}${you}`);
  }
  if (r.results.length) lines.push("", "Did it work (tracker numbers):", ...r.results.map((x) => `- ${x.title}: ${x.label} ${x.before} → ${x.after ?? "?"} (${x.verdict})`));
  if (r.unmeasured.length) lines.push("", `No tracker numbers: ${r.unmeasured.map((u) => u.title).join("; ")}. Ask me how I'd know these moved, and suggest one number I could track, if there is one.`);
  if (r.stuck.length) lines.push("", `Stuck (nothing in 30 days): ${r.stuck.map((s) => s.title).join("; ")}.`);
  if (r.fresh.length) lines.push("", `New: ${r.fresh.map((f) => `${f.title} (${hours(f.hours7)} this week)`).join("; ")}.`);
  lines.push("", "Ask me what went well and what didn't, then propose: goal changes (swap, close, link), any standing rule for my daily brief, and this week's three. Change nothing until I say yes.");
  return lines.join("\n");
}
