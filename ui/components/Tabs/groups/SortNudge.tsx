/** Shown once, with many tabs open and no groups yet. */
import { SparkIcon } from "./icons";

export function SortNudge({ count, onSort, onLater }: { count: number; onSort: () => void; onLater: () => void }) {
  return (
    <div className="tg-nudge" role="status">
      <span className="tg-spark"><SparkIcon /></span>
      <div>
        <b>{count} tabs open.</b>
        <span>Pen can put them in groups, one per goal, so you only see what you're working on.</span>
        <footer>
          <button className="tg-primary" onClick={onSort}>Sort them</button>
          <button className="tg-ghost" onClick={onLater}>Not now</button>
        </footer>
      </div>
    </div>
  );
}
