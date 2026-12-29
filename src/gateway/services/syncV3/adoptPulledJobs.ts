/**
 * Jobs that exist in the app's repo but not on this computer yet: made in the
 * cloud (Claude via MCP papr_create_job, cloud Pen) and committed through
 * app-repo-writer. A pull maps their files to Jobs/{id}/ like any linked job,
 * and JobsService.reloadJobs() adopts the new folder into jobs.json.
 *
 * Only a job whose own job.json says it belongs to this app, whose folder is
 * free here, and that this computer didn't delete on purpose. And only when the
 * user asked (Get updates, Install in "In your cloud"): an automatic pull never
 * adopts a job, and adopted jobs arrive paused (jobs/heldJobs.ts).
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Repo job folder ids whose upstream job.json lists appId and that this computer can take. */
export async function adoptableJobIds(
  paprDir: string,
  appId: string,
  upstreamFiles: ReadonlyMap<string, string>,
  options: { userAsked: boolean } = { userAsked: false },
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!options.userAsked) return out;
  const candidates = new Set<string>();
  for (const repoPath of upstreamFiles.keys()) {
    const parts = repoPath.split("/");
    if (parts[0] === "jobs" && parts.length >= 3 && JOB_ID.test(parts[1]!)) candidates.add(parts[1]!);
  }
  if (candidates.size === 0) return out;
  const { readJobTombstones } = await import("../jobs/jobTombstones.js");
  const deleted = await readJobTombstones(paprDir).catch(() => new Set<string>());
  for (const id of candidates) {
    if (deleted.has(id)) continue;
    const raw = upstreamFiles.get(`jobs/${id}/job.json`);
    if (!raw) continue;
    try {
      const job = JSON.parse(raw) as { id?: unknown; appIds?: unknown };
      if (job.id !== id || !Array.isArray(job.appIds) || !job.appIds.includes(appId)) continue;
    } catch {
      continue;
    }
    const taken = await fs.stat(path.join(paprDir, "Jobs", id)).then(() => true, () => false);
    if (!taken) out.add(id);
  }
  return out;
}

/** Where a repo path of an adoptable job is written (Jobs/{id}/...), or null. */
export function adoptedJobRealPath(paprDir: string, repoPath: string, adoptable: ReadonlySet<string>): string | null {
  const parts = repoPath.split("/");
  if (parts[0] !== "jobs" || parts.length < 3 || !adoptable.has(parts[1]!)) return null;
  if (parts.some((p) => p === ".." || p === "")) return null;
  return path.join(paprDir, "Jobs", ...parts.slice(1));
}
