/**
 * Guardrails for cloud-hosted POST /api/app/backend/:action.
 *
 * /api/db/* already has a per-session rate limiter (dbRequestGuard). Backend
 * actions had none, so one browser tab could queue hundreds of actions on an
 * instance and push every other app's calls past their timeouts
 * (inc-20261207-app-host-slo: one rep's autosave sent ~820 `srp` saves).
 *
 * Two layers, both keyed by caller + app:
 *  1. Sliding-window rate limit (calls per minute).
 *  2. In-flight cap: how many actions one caller may have running at once on
 *     this instance. Extra calls get 429 immediately instead of waiting in the
 *     worker queue, where they would burn their timeout anyway.
 *
 * Mode (CLOUD_BACKEND_ACTION_LIMIT_MODE): "off" | "log" | "enforce".
 * Default "log": over-limit calls are counted and logged but still run, so the
 * thresholds can be sized from real traffic before enforcement.
 *
 * Defaults sized from 7 days of traffic (Dec 1-8 2026, 106 callers): 60/min is
 * exceeded only by the incident caller (111/min peak; next highest 40/min).
 * In-flight peaks of 7-12 are normal page loads that fan out in parallel, so
 * the cap is 8, not 3; worker concurrency handles the rest.
 *
 * State is in-process and best-effort; a fresh instance starts empty.
 */

import * as crypto from "crypto";

export type BackendLimitMode = "off" | "log" | "enforce";

const WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 10_000;

function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function backendLimitMode(): BackendLimitMode {
  const raw = (process.env["CLOUD_BACKEND_ACTION_LIMIT_MODE"] ?? "log").trim().toLowerCase();
  return raw === "off" || raw === "enforce" ? raw : "log";
}

export function backendLimits(): { perMinute: number; maxInFlight: number } {
  return {
    perMinute: envNumber("CLOUD_BACKEND_ACTION_LIMIT_PER_MIN", 60),
    maxInFlight: envNumber("CLOUD_BACKEND_ACTION_MAX_IN_FLIGHT", 8),
  };
}

const windows = new Map<string, number[]>();
const inFlight = new Map<string, number>();

function sweep(now: number): void {
  if (windows.size < MAX_TRACKED_KEYS) return;
  for (const [key, ts] of windows) {
    if (ts.length === 0 || now - ts[ts.length - 1] > WINDOW_MS) windows.delete(key);
  }
}

export function backendActionKey(input: {
  appId: string;
  userId?: string;
  sessionToken?: string;
  shareToken?: string;
  paprApiKey?: string;
  ip?: string;
}): string {
  const who =
    input.userId ?? input.sessionToken ?? input.paprApiKey ?? input.shareToken ?? input.ip ?? "anonymous";
  return crypto.createHash("sha256").update(`${input.appId}|${who}`).digest("hex").slice(0, 24);
}

export type BackendAdmitResult =
  | { allowed: true; overLimit: false; release: () => void }
  | {
      allowed: boolean;
      overLimit: true;
      reason: "rate" | "in_flight";
      retryAfterSec: number;
      release: () => void;
    };

/**
 * Admit one backend action call. Always call `release()` when the action
 * finishes (success or error). In "log" mode over-limit calls are allowed but
 * reported with overLimit: true so the caller can log them.
 */
export function admitBackendAction(key: string, now = Date.now()): BackendAdmitResult {
  const mode = backendLimitMode();
  const noop = () => {};
  if (mode === "off") return { allowed: true, overLimit: false, release: noop };

  const { perMinute, maxInFlight } = backendLimits();
  sweep(now);
  let ts = windows.get(key);
  if (!ts) {
    ts = [];
    windows.set(key, ts);
  }
  const cutoff = now - WINDOW_MS;
  while (ts.length > 0 && ts[0] < cutoff) ts.shift();

  const running = inFlight.get(key) ?? 0;
  let reason: "rate" | "in_flight" | null = null;
  let retryAfterSec = 0;
  if (ts.length >= perMinute) {
    reason = "rate";
    retryAfterSec = Math.max(1, Math.ceil((ts[0] + WINDOW_MS - now) / 1000));
  } else if (running >= maxInFlight) {
    reason = "in_flight";
    retryAfterSec = 1;
  }

  const enforce = mode === "enforce";
  if (reason && enforce) {
    return { allowed: false, overLimit: true, reason, retryAfterSec, release: noop };
  }

  ts.push(now);
  inFlight.set(key, running + 1);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const n = (inFlight.get(key) ?? 1) - 1;
    if (n <= 0) inFlight.delete(key);
    else inFlight.set(key, n);
  };
  if (reason) return { allowed: true, overLimit: true, reason, retryAfterSec, release };
  return { allowed: true, overLimit: false, release };
}

/** Test helper. */
export function resetBackendActionGuard(): void {
  windows.clear();
  inFlight.clear();
}
