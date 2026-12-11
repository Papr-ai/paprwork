/**
 * Goal work that needs you, as Papr items in Need you → From apps and Papr (same card as any other):
 * confirm Pen's priority goals, pick them, set goals, review proposed goals. Only when there's something
 * to do; the goals themselves live on the Goals tab. The week in review is the banner on Today.
 */
import { focusApi } from "./focusApi";
import { picksFrom } from "./EditThree";
import type { FocusData } from "./useFocusData";

export interface GoalAct { key: string; kind: string; title: string; body: string; go: [string, () => void]; alt?: [string, () => void] }
type Open = (view: "goal" | "edit" | "review" | "week", id?: string) => void;

export function goalActions(d: FocusData, open: Open, toGoals: () => void): GoalAct[] {
  const out: GoalAct[] = [];
  const s = d.state, three = d.three;
  if (s && three.length && s.source === "pen" && !s.confirmed) {
    const confirm = async () => { try { d.setState(await focusApi.saveThree(picksFrom(three))); } catch { /* stays */ } };
    out.push({ key: "goals:confirm", kind: "Goals", title: "Confirm your priority goals", body: `Pen picked: ${three.map((g) => g.title).join(" · ")}`,
      go: ["Confirm", () => void confirm()], alt: ["Change", () => open("edit")] });
  } else if (s && !three.length && d.goals && !d.goals.isEmpty) {
    out.push({ key: "goals:pick", kind: "Goals", title: "Pick your priority goals", body: "Up to three. Pen ranks their work first.", go: ["Pick goals", () => open("edit")] });
  } else if (d.goals?.isEmpty) {
    out.push({ key: "goals:add", kind: "Goals", title: "Set your goals", body: "Pen can draft them from your chats and apps.", go: ["Go to Goals", toGoals] });
  }
  const proposed = d.goals?.proposedCount ?? 0;
  if (proposed) out.push({ key: "goals:proposed", kind: "Goals", title: `Review ${proposed} proposed ${proposed === 1 ? "goal" : "goals"}`, body: "Pen proposed these from your work. Keep or drop them.", go: ["Review", toGoals] });
  return out;
}

/** Same markup as an app's card in From apps and Papr. */
export function GoalActCard({ a }: { a: GoalAct }) {
  return (
    <article className="hcard">
      <div className="hcard-t"><span className="hcard-meta"><b>{a.kind}</b><span>Papr</span></span><h5>{a.title}</h5>{a.body ? <p className="hcard-body">{a.body}</p> : null}</div>
      <div className="hcard-a">
        <button type="button" className="hgo" onClick={a.go[1]}>{a.go[0]}</button>
        {a.alt ? <button type="button" className="hquiet" onClick={a.alt[1]}>{a.alt[0]}</button> : null}
      </div>
    </article>
  );
}
