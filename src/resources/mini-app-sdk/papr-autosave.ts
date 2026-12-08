/**
 * Autosave for typed content — the safe default for drafts, notes, plans.
 *
 *   import { papr } from '/__papr__/papr-sdk.ts';
 *   const saver = papr.autosave('plan:' + planId, {
 *     save: (state) => fetch('/api/app/backend/plan-save', {
 *       method: 'POST', headers: { 'Content-Type': 'application/json' },
 *       body: JSON.stringify({ params: { id: planId, body: JSON.stringify(state) } }),
 *     }).then((r) => { if (!r.ok) throw new Error(String(r.status)); }),
 *     idleMs: 3000,
 *   });
 *   textarea.oninput = () => saver.change(readForm());   // cheap: local only
 *   const restored = saver.restore();                     // unsaved local copy, if any
 *
 * What it guarantees (inc-20261207-app-host-slo — a per-keystroke save took
 * down the app host):
 *  - Edits go to localStorage immediately; nothing is lost on reload/crash.
 *  - The server is called only after `idleMs` without edits (min 2s), on blur
 *    of the page, on pagehide/visibilitychange, or on `flush()`.
 *  - At most one save is in flight. Edits made during a save are coalesced
 *    into a single follow-up save of the latest state (latest wins).
 *  - Failed saves retry with backoff (2s → 60s) and honour 429 Retry-After.
 *  - `maxWaitMs` (default 30s) bounds how long continuous typing can go
 *    unsaved on the server.
 */

export type AutosaveStatus = "idle" | "pending" | "saving" | "saved" | "error";

export interface AutosaveOptions<T> {
  /** Persist the latest state. Throw (or reject) to retry later. */
  save: (state: T) => Promise<unknown>;
  /** Quiet time after the last edit before saving. Clamped to >= 2000. */
  idleMs?: number;
  /** Save at least this often while the user keeps typing. Default 30000. */
  maxWaitMs?: number;
  onStatus?: (status: AutosaveStatus, error?: unknown) => void;
  /** Override storage (tests). Defaults to window.localStorage. */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

export interface Autosaver<T> {
  /** Record a change. Local only; schedules a server save. */
  change: (state: T) => void;
  /** Save now if anything is unsaved; resolves when the server has it. */
  flush: () => Promise<void>;
  /** Unsaved local copy left from a previous session, or null. */
  restore: () => T | null;
  status: () => AutosaveStatus;
  dispose: () => void;
}

const MIN_IDLE_MS = 2_000;

export function autosave<T>(key: string, opts: AutosaveOptions<T>): Autosaver<T> {
  const idleMs = Math.max(MIN_IDLE_MS, opts.idleMs ?? 3_000);
  const maxWaitMs = Math.max(idleMs, opts.maxWaitMs ?? 30_000);
  const store = opts.storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  const storeKey = `papr-autosave:${key}`;

  let latest: { state: T } | null = null;
  let dirtySince = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let backoffMs = 0;
  let current: AutosaveStatus = "idle";

  const set = (s: AutosaveStatus, err?: unknown) => {
    current = s;
    opts.onStatus?.(s, err);
  };

  const schedule = (delay: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(), delay);
  };

  async function run(): Promise<void> {
    timer = null;
    if (inFlight) return inFlight; // the in-flight save re-checks `latest` when done
    if (!latest) return;
    const pending = latest;
    latest = null;
    dirtySince = 0;
    set("saving");
    inFlight = (async () => {
      try {
        await opts.save(pending.state);
        backoffMs = 0;
        if (!latest) store?.removeItem(storeKey);
        set(latest ? "pending" : "saved");
      } catch (err) {
        if (!latest) latest = pending; // keep newest; never resave older over newer
        const retryAfter = Number((err as { retryAfterSec?: number })?.retryAfterSec) * 1000;
        backoffMs = Math.min(60_000, Math.max(retryAfter || 0, backoffMs ? backoffMs * 2 : 2_000));
        set("error", err);
      } finally {
        inFlight = null;
      }
      if (latest) schedule(backoffMs || idleMs);
    })();
    return inFlight;
  }

  const onHide = () => {
    if (document.visibilityState === "hidden" || !document.hasFocus()) void run();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", onHide);
    window.addEventListener("blur", onHide);
    document.addEventListener("visibilitychange", onHide);
  }

  return {
    change(state: T) {
      latest = { state };
      try {
        store?.setItem(storeKey, JSON.stringify(state));
      } catch {
        /* quota or private mode: server save still happens */
      }
      const now = Date.now();
      if (!dirtySince) dirtySince = now;
      set(inFlight ? "saving" : "pending");
      if (inFlight) return; // follow-up save is scheduled when it finishes
      const waited = now - dirtySince;
      schedule(waited >= maxWaitMs ? 0 : Math.max(backoffMs, Math.min(idleMs, maxWaitMs - waited)));
    },
    async flush() {
      if (timer) clearTimeout(timer);
      if (inFlight) await inFlight;
      await run();
    },
    restore() {
      try {
        const raw = store?.getItem(storeKey);
        return raw ? (JSON.parse(raw) as T) : null;
      } catch {
        return null;
      }
    },
    status: () => current,
    dispose() {
      if (timer) clearTimeout(timer);
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onHide);
        window.removeEventListener("blur", onHide);
        document.removeEventListener("visibilitychange", onHide);
      }
    },
  };
}
