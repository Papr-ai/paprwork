/**
 * When the app host stops waiting on memory's job-run (90s), the run keeps going
 * on the memory server. Follow it by status instead of reporting a false failure.
 */
export type TrackedJobStatus = {
  status?: string;
  name?: string;
  completedAt?: string;
  lastOutput?: string;
  error?: string | null;
};

const TERMINAL = new Set(["completed", "failed", "cancelled", "error", "idle"]);

export function isRuntimeWaitTimeout(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /Memory server request timed out after \d+ms/.test(message);
}

export async function trackRuntimeJobUntilDone(opts: {
  jobId: string;
  /** Only a status completed at or after this counts (ISO time the run started). */
  startedAt: string;
  getStatus: () => Promise<TrackedJobStatus | null>;
  onDone: (status: TrackedJobStatus) => void;
  onGiveUp: () => void;
  intervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const interval = opts.intervalMs ?? 5_000;
  const deadline = Date.now() + (opts.maxWaitMs ?? 60 * 60_000);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = Date.parse(opts.startedAt);
  while (Date.now() < deadline) {
    try {
      const s = await opts.getStatus();
      if (s === null) return opts.onGiveUp();
      const status = String(s.status ?? "").toLowerCase();
      const done = s.completedAt ? Date.parse(s.completedAt) : NaN;
      // A completedAt older than this run is the previous run's result.
      if (TERMINAL.has(status) && status !== "idle" && (Number.isNaN(done) || done >= started - 1_000)) {
        return opts.onDone(s);
      }
    } catch {
      // transient status error: keep following
    }
    await sleep(interval);
  }
  opts.onGiveUp();
}
