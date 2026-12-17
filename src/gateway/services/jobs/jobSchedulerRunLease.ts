/**
 * Cross-side scheduler run lease client (desktop ↔ cloud via memory server).
 */

import { cloudApiFetch } from "../../utils/cloudApiClient.js";
import { isPaprSignInRequired } from "../../utils/paprApiKeyRefresh.js";

const HOLDER = "desktop";

interface AcquireResponse {
  acquired: boolean;
  runId?: string;
}

interface ReleaseResponse {
  released: boolean;
}

export interface SchedulerRunLeaseResult {
  acquired: boolean;
  runId?: string;
  /** The lease service could not answer (non-2xx, offline, logged out). */
  unavailable?: boolean;
  /** Set on 429: how long the server asked every caller to wait. */
  retryAfterMs?: number;
}

/** Used when a 429 carries no Retry-After header. */
const DEFAULT_RETRY_AFTER_MS = 60_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 15 * 60_000;

/** Retry-After is either delta-seconds or an HTTP date. Exported for tests. */
export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!header) {
    return undefined;
  }
  const trimmed = header.trim();
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) {
      return undefined;
    }
    ms = at - nowMs;
  }
  return Math.min(Math.max(ms, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
}

export async function tryAcquireSchedulerRunLease(
  jobId: string,
  dueAt: string,
): Promise<SchedulerRunLeaseResult> {
  // Revoked key: every call would be a 401. Answer "unavailable" without asking, so the
  // scheduler backs off locally instead of sending hundreds of rejected calls a minute
  // (memory 2026-12-14: one desktop sent ~500/min with a revoked sk-org key).
  if (isPaprSignInRequired()) {
    return { acquired: false, unavailable: true };
  }
  try {
    const res = await cloudApiFetch("/v1/cloud/runtime/scheduler-run-lease/acquire", {
      method: "POST",
      body: { jobId, dueAt, holder: HOLDER },
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      console.warn(
        `[SchedulerRunLease] acquire failed (${res.status}) job=${jobId} dueAt=${dueAt}`,
      );
      // Contention comes back as 200 { acquired: false }. A non-2xx means the
      // lease service could not answer, which is not the same as being refused.
      if (res.status === 429) {
        return {
          acquired: false,
          unavailable: true,
          retryAfterMs:
            parseRetryAfterMs(res.headers.get("retry-after")) ?? DEFAULT_RETRY_AFTER_MS,
        };
      }
      return { acquired: false, unavailable: true };
    }
    const data = (await res.json()) as AcquireResponse;
    return { acquired: data.acquired, runId: data.runId };
  } catch (err) {
    console.warn(
      `[SchedulerRunLease] acquire error job=${jobId} dueAt=${dueAt}:`,
      err,
    );
    // Logged out, offline, or memory unreachable.
    return { acquired: false, unavailable: true };
  }
}

export async function releaseSchedulerRunLease(
  jobId: string,
  dueAt: string,
  runId: string,
): Promise<void> {
  try {
    const res = await cloudApiFetch("/v1/cloud/runtime/scheduler-run-lease/release", {
      method: "POST",
      body: { jobId, dueAt, runId, holder: HOLDER },
      timeoutMs: 10_000,
    });
    if (!res.ok) {
      console.warn(
        `[SchedulerRunLease] release failed (${res.status}) job=${jobId} runId=${runId}`,
      );
      return;
    }
    const data = (await res.json()) as ReleaseResponse;
    if (!data.released) {
      console.warn(
        `[SchedulerRunLease] release not confirmed job=${jobId} runId=${runId}`,
      );
    }
  } catch (err) {
    console.warn(
      `[SchedulerRunLease] release error job=${jobId} runId=${runId}:`,
      err,
    );
  }
}
