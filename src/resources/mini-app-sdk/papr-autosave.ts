/**
 * Autosave for typed content — the safe default for drafts, notes, plans.
 *
 *   import { papr } from '/__papr__/papr-sdk.ts';
 *   const plan = await loadPlan(id);                      // { body, version }
 *   const saver = papr.autosave('plan:' + id, {
 *     version: plan.version,                              // enables the version check
 *     save: async (state, { baseVersion }) => {
 *       const r = await fetch('/api/app/backend/plan-save', {
 *         method: 'POST', headers: { 'Content-Type': 'application/json' },
 *         body: JSON.stringify({ params: { id, body: JSON.stringify(state), baseVersion: String(baseVersion) } }),
 *       });
 *       if (!r.ok) throw Object.assign(new Error(String(r.status)), { status: r.status });
 *       return (await r.json()).stdout;                   // { version } or { conflict: true, version }
 *     },
 *     onConflict: ({ serverVersion }) => showBanner('Changed elsewhere', {
 *       reload: () => saver.takeTheirs(serverVersion),    // then reload the plan
 *       keep:   () => saver.keepMine(serverVersion),      // overwrite with this tab's copy
 *     }),
 *   });
 *   textarea.oninput = () => saver.change(readForm());    // cheap: local only
 *   const draft = saver.restore();                        // { state, stale } | null
 *
 * Guarantees (inc-20261207-app-host-slo — a per-keystroke save took down the app host):
 *  - Edits go to localStorage immediately; nothing is lost on reload/crash.
 *  - The server is called only after `idleMs` without edits (min 2s), on page
 *    blur/hide, or on `flush()`. At most one save is in flight; edits made
 *    during a save coalesce into one follow-up save of the latest state.
 *  - Failed saves retry with backoff (2s → 60s) and honour 429 Retry-After.
 *  - With `version`: every save carries `baseVersion`. If the server copy moved
 *    (save returns `{ conflict: true }` or throws status 409) autosave stops and
 *    calls `onConflict` instead of overwriting someone else's work. `restore()`
 *    marks a local draft `stale` when it was based on an older server version.
 *
 * Server side (one statement): UPDATE plans SET body=?, version=version+1
 *   WHERE id=? AND version=?  → 0 rows changed = conflict.
 */

export type AutosaveStatus = "idle" | "pending" | "saving" | "saved" | "error" | "conflict";
export type AutosaveVersion = string | number;

export interface AutosaveConflict<T> {
  /** Server's current version, when the save result reported it. */
  serverVersion?: AutosaveVersion;
  /** The unsaved local state that was rejected. */
  local: T;
}

export interface AutosaveOptions<T> {
  /**
   * Persist the latest state. Throw (or reject) to retry later.
   * With `version`: return `{ version }` on success, or `{ conflict: true, version? }`
   * (or throw with status 409) when baseVersion is no longer current.
   */
  save: (state: T, ctx: { baseVersion?: AutosaveVersion }) => Promise<unknown>;
  /** Server version the editor loaded. Turns on the version check. */
  version?: AutosaveVersion;
  /** Quiet time after the last edit before saving. Clamped to >= 2000. */
  idleMs?: number;
  /** Save at least this often while the user keeps typing. Default 30000. */
  maxWaitMs?: number;
  onStatus?: (status: AutosaveStatus, error?: unknown) => void;
  onConflict?: (conflict: AutosaveConflict<T>) => void;
  /** Override storage (tests). Defaults to window.localStorage. */
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

export interface Autosaver<T> {
  /** Record a change. Local only; schedules a server save. */
  change: (state: T) => void;
  /** Save now if anything is unsaved; resolves when the server has it. */
  flush: () => Promise<void>;
  /** Unsaved local copy from a previous session. `stale` = based on an older server version. */
  restore: () => { state: T; stale: boolean } | null;
  /** After a conflict: overwrite the server with the local copy. */
  keepMine: (serverVersion?: AutosaveVersion) => Promise<void>;
  /** After a conflict: drop the local copy; the app reloads the server copy. */
  takeTheirs: (serverVersion?: AutosaveVersion) => void;
  status: () => AutosaveStatus;
  version: () => AutosaveVersion | undefined;
  dispose: () => void;
}

interface Stored<T> {
  state: T;
  baseVersion?: AutosaveVersion;
}

const MIN_IDLE_MS = 2_000;

function readVersion(result: unknown): { conflict: boolean; version?: AutosaveVersion } {
  if (!result || typeof result !== "object") return { conflict: false };
  const r = result as { conflict?: unknown; version?: unknown };
  const v = typeof r.version === "string" || typeof r.version === "number" ? r.version : undefined;
  return { conflict: r.conflict === true, version: v };
}

export function autosave<T>(key: string, opts: AutosaveOptions<T>): Autosaver<T> {
  const idleMs = Math.max(MIN_IDLE_MS, opts.idleMs ?? 3_000);
  const maxWaitMs = Math.max(idleMs, opts.maxWaitMs ?? 30_000);
  const store = opts.storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
  const storeKey = `papr-autosave:${key}`;
  const versioned = opts.version !== undefined;

  let baseVersion = opts.version;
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
  const persistLocal = (state: T) => {
    try {
      store?.setItem(storeKey, JSON.stringify({ state, baseVersion } satisfies Stored<T>));
    } catch {
      /* quota or private mode: server save still happens */
    }
  };
  const schedule = (delay: number) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(), delay);
  };

  async function run(): Promise<void> {
    timer = null;
    if (inFlight) return inFlight; // the in-flight save re-checks `latest` when done
    if (!latest || current === "conflict") return;
    const pending = latest;
    latest = null;
    dirtySince = 0;
    set("saving");
    inFlight = (async () => {
      try {
        const res = readVersion(await opts.save(pending.state, { baseVersion }));
        if (res.conflict) throw Object.assign(new Error("conflict"), { status: 409, version: res.version });
        if (res.version !== undefined) baseVersion = res.version;
        backoffMs = 0;
        if (latest) persistLocal(latest.state);
        else store?.removeItem(storeKey);
        set(latest ? "pending" : "saved");
      } catch (err) {
        if (!latest) latest = pending; // keep newest; never resave older over newer
        const e = err as { status?: number; version?: AutosaveVersion; retryAfterSec?: number };
        if (versioned && e?.status === 409) {
          set("conflict", err);
          opts.onConflict?.({ serverVersion: e.version, local: latest.state });
          return; // stop: no retries until keepMine / takeTheirs
        }
        const retryAfter = Number(e?.retryAfterSec) * 1000;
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
      persistLocal(state);
      if (current === "conflict") return; // kept locally until the user resolves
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
        if (!raw) return null;
        const saved = JSON.parse(raw) as Stored<T>;
        const stale = versioned && saved.baseVersion !== undefined && saved.baseVersion !== opts.version;
        return { state: saved.state, stale };
      } catch {
        return null;
      }
    },
    async keepMine(serverVersion?: AutosaveVersion) {
      if (serverVersion !== undefined) baseVersion = serverVersion;
      set(latest ? "pending" : "idle");
      await this.flush();
    },
    takeTheirs(serverVersion?: AutosaveVersion) {
      if (timer) clearTimeout(timer);
      if (serverVersion !== undefined) baseVersion = serverVersion;
      latest = null;
      dirtySince = 0;
      store?.removeItem(storeKey);
      set("idle");
    },
    status: () => current,
    version: () => baseVersion,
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
