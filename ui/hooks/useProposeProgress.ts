/**
 * Live "Step 3 of 6 · Uploading… 45%" for a proposal being sent from this
 * copy. The gateway broadcasts cloud-propose:progress (proposeProgress.ts).
 */

import { useEffect, useState } from "react";

export interface ProposeProgressView {
  step: number;
  total: number;
  label: string;
  percent?: number;
  detail?: string;
}

export function formatProposeProgress(p: ProposeProgressView): string {
  const pct = typeof p.percent === "number" ? ` ${p.percent}%` : "";
  return `Step ${p.step} of ${p.total} · ${p.label}${pct}`;
}

/** 0-100 across all steps, for the bar. */
export function proposeProgressPercent(p: ProposeProgressView): number {
  const within = (p.percent ?? 0) / 100;
  return Math.max(0, Math.min(100, Math.round(((p.step - 1 + within) / p.total) * 100)));
}

export function useProposeProgress(installedAppId: string, active: boolean): ProposeProgressView | null {
  const [progress, setProgress] = useState<ProposeProgressView | null>(null);

  useEffect(() => {
    if (!active) {
      setProgress(null);
      return;
    }
    const onBroadcast = (event: Event) => {
      const d = (event as CustomEvent).detail as
        | { type?: string; data?: ProposeProgressView & { installedAppId?: string } }
        | undefined;
      if (d?.type !== "cloud-propose:progress" || !d.data) return;
      if (d.data.installedAppId !== installedAppId) return;
      const { step, total, label, percent, detail } = d.data;
      setProgress({ step, total, label, percent, detail });
    };
    window.addEventListener("gateway-broadcast", onBroadcast);
    return () => window.removeEventListener("gateway-broadcast", onBroadcast);
  }, [installedAppId, active]);

  return progress;
}
