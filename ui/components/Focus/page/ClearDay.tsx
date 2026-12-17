/**
 * Today with nothing that needs you: say so, calmly, instead of an empty page. A droplet settles and a
 * check draws in (once; static with reduced motion). One line on what's still moving (Waiting on),
 * one way forward (your goals).
 */
import { ArrowIcon } from "./icons";

export function ClearDay({ waiting, openGoals }: { waiting: number; openGoals?: () => void }) {
  const title = new Date().getHours() >= 17 ? "You're clear for tonight" : "You're clear for today";
  return (
    <section className="hclear" aria-live="polite">
      <div className="hclear-orb" aria-hidden="true">
        <span className="hclear-ring" />
        <svg viewBox="0 0 24 24" className="hclear-check"><path d="M6.5 12.5l3.5 3.5 7.5-8" /></svg>
      </div>
      <h3>{title}</h3>
      <p>
        Nothing needs you right now. New asks from teammates and apps show up here as they come in.
        {waiting ? ` ${waiting === 1 ? "One thing is" : `${waiting} things are`} with someone else.` : ""}
      </p>
      {openGoals ? (
        <button type="button" className="t3link hclear-go" onClick={openGoals}>Move a goal forward <ArrowIcon /></button>
      ) : null}
    </section>
  );
}
