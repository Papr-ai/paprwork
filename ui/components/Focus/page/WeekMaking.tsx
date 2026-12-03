/**
 * While Pen makes a week: "the week develops". Seven frames (Mon–Sun) sit dark like film in a tray
 * and develop one by one from left to right, the way a print comes up in a darkroom. Under them, one
 * line says what is really happening (reading → writing → painting N of M scenes), driven by the
 * server's progress, never a fake timer. Motion is slow and continuous (no spinner); reduced motion
 * shows the frames lit to match real progress.
 */
import { useEffect, useState } from "react";
import { focusApi, type WeekProgress } from "./focusApi";

const DAYS = ["M", "T", "W", "T", "F", "S", "S"];

export function stageLine(p: WeekProgress | undefined): string {
  if (!p || p.stage === "reading") return "Reading your week";
  if (p.stage === "writing") return "Writing your story";
  if (p.total > 0) return `Painting scene ${Math.min(p.painted + 1, p.total)} of ${p.total}`;
  return "Painting your scenes";
}

/** 0..1 across the three stages; painting fills the last half. */
export function share(p: WeekProgress | undefined): number {
  if (!p || p.stage === "reading") return 0.12;
  if (p.stage === "writing") return 0.35;
  return 0.5 + 0.5 * (p.total ? p.painted / p.total : 0);
}

export function WeekMaking({ week, onReady }: { week: string | null; onReady: () => void }) {
  const [p, setP] = useState<WeekProgress[]>([]);
  useEffect(() => {
    let live = true, seen = false;
    const tick = async () => {
      const r = await focusApi.weekProgress().catch(() => ({ progress: [] as WeekProgress[] }));
      if (!live) return;
      const list = Array.isArray(r?.progress) ? r.progress : [];
      setP(list);
      const mine = list.find((x) => x.week === week);
      if (mine) seen = true;
      // Done when this week has left the queue (or nothing is being made at all).
      if ((seen && !mine) || !list.length) { onReady(); return; }
      window.setTimeout(() => void tick(), 900);
    };
    void tick();
    return () => { live = false; };
  }, [week, onReady]);

  const mine = p.find((x) => x.week === week) ?? p[0];
  const lit = Math.round(share(mine) * 7);
  return (
    <div className="wkm" role="status" aria-live="polite" data-testid="week-making">
      <div className="wkm-tray" aria-hidden="true">
        {DAYS.map((d, j) => (
          <i key={j} className={j < lit ? "lit" : j === lit ? "now" : ""} style={{ ["--j" as string]: j }}><b /><em>{d}</em></i>
        ))}
      </div>
      <p className="wkm-line">{stageLine(mine)}<span className="wkm-dots"><i /><i /><i /></span></p>
      <p className="wkm-sub">{mine ? `Week of ${mine.range}` : "Last week"}{p.length > 1 ? ` · ${p.length - 1} more after this` : ""}</p>
    </div>
  );
}
