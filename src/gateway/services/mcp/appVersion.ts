/**
 * "Did this app's data change?" for open cards in Claude.
 *
 * When Claude changes an app through the connector (papr_db_write, papr_run_job, a write
 * action), we bump the app's version. Open cards poll papr_app_version and reload their app
 * when it moves, so the user sees the change without pressing Refresh.
 *
 * Kept in memory and mirrored to the shared GCS cache, so a bump on one app-host instance
 * is seen by a card whose polls land on another.
 */
import { gcsCacheGet, gcsCachePut } from "../appRuntime/gcsSharedCache.js";

export type AppRef = { namespaceId: string; slug: string };

const key = (r: AppRef) => `mcp/app-version/${r.namespaceId}/${r.slug}`;
const local = new Map<string, number>();
const remote = new Map<string, { at: number; v: number }>();
const REMOTE_TTL_MS = 3_000;
const MAX = 5_000;

export function bumpAppVersion(ref: AppRef, now = Date.now()): number {
  const k = key(ref);
  const v = Math.max(now, (local.get(k) ?? 0) + 1);
  if (local.size >= MAX && !local.has(k)) local.delete(local.keys().next().value as string);
  local.set(k, v);
  remote.set(k, { at: now, v });
  gcsCachePut(k, { content: String(v), contentType: "text/plain" }, now + 7 * 86_400_000);
  return v;
}

export async function appVersion(ref: AppRef, now = Date.now(), get = gcsCacheGet): Promise<number> {
  const k = key(ref);
  let r = remote.get(k);
  if (!r || now - r.at > REMOTE_TTL_MS) {
    const file = await get(k).catch(() => null);
    const v = Number(file?.content ?? 0);
    r = { at: now, v: Number.isFinite(v) ? v : 0 };
    if (remote.size >= MAX && !remote.has(k)) remote.delete(remote.keys().next().value as string);
    remote.set(k, r);
  }
  return Math.max(local.get(k) ?? 0, r.v);
}

/** Tests only. */
export function resetAppVersions(): void {
  local.clear();
  remote.clear();
}
