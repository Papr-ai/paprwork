/**
 * Gone quiet: an ask you sent that nobody has touched in two weeks. It leaves Waiting on and its count,
 * and sits folded under it so you can Nudge or Close it. Pen never closes it for you.
 * Anything with a reply, in progress, or a promised date still ahead stays in Waiting on.
 */
export const QUIET_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

export interface QuietInput { at: string; state: string; reply?: string | null; replyAt?: string | null; nudgedAt?: string | null; promisedAt?: string | null; mine?: { at: string } | null }

/** When anyone last moved it: you asked, nudged or wrote; they replied. */
export function lastMove(w: QuietInput): number {
  return Math.max(...[w.at, w.nudgedAt, w.replyAt, w.mine?.at].map((t) => (t ? Date.parse(t) : 0)).filter((n) => !Number.isNaN(n)), 0);
}

export function isQuiet(w: QuietInput, now = Date.now()): boolean {
  if (w.reply || w.state === "in_progress") return false;
  if (w.promisedAt && Date.parse(w.promisedAt) > now) return false;
  return now - lastMove(w) >= QUIET_AFTER_MS;
}

/** Days since the last move, for "quiet 16 days". */
export const quietDays = (w: QuietInput, now = Date.now()) => Math.floor((now - lastMove(w)) / 86_400_000);
