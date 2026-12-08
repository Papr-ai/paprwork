/**
 * Live progress for a proposal (Send to owner / Publish now).
 *
 * A proposal of a large app can take many minutes (TruPointe, Dec 2026: 18 min
 * for 698 deleted handlers) and the sheet only said "Sending proposal…", so
 * people assumed it was stuck and sent it again. Each step is broadcast to the
 * renderer; the git upload also reports its own percentage.
 */

export const PROPOSE_TOTAL_STEPS = 6;

export interface ProposeProgress {
  installedAppId: string;
  /** 1-based step, out of PROPOSE_TOTAL_STEPS. */
  step: number;
  total: number;
  label: string;
  /** 0-100 within the step, when the step can measure it (upload). */
  percent?: number;
  detail?: string;
}

export const PROPOSE_PROGRESS_EVENT = "cloud-propose:progress";

/** "Writing objects:  45% (120/266), 3.1 MiB | 2 MiB/s" → { phase, percent }. */
export function parseGitProgressLine(
  line: string,
): { phase: "counting" | "compressing" | "writing"; percent: number } | null {
  const m = /(Counting|Compressing|Writing) objects:\s+(\d{1,3})%/.exec(line);
  if (!m) return null;
  const phase = m[1]!.toLowerCase() as "counting" | "compressing" | "writing";
  return { phase, percent: Math.min(100, Number(m[2])) };
}

/** Upload percent across compress (first 20%) and write (last 80%). */
export function gitPushPercent(phase: "counting" | "compressing" | "writing", percent: number): number {
  if (phase === "writing") return 20 + Math.round(percent * 0.8);
  if (phase === "compressing") return Math.round(percent * 0.2);
  return 0;
}

export async function reportProposeProgress(p: ProposeProgress): Promise<void> {
  try {
    const { broadcast } = await import("../../websocket/index.js");
    broadcast({ type: PROPOSE_PROGRESS_EVENT, data: p });
  } catch {
    // Progress is cosmetic; never fail a proposal over it.
  }
}
