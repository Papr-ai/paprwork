/**
 * Persist deleted job IDs so git/metadata merge cannot resurrect them locally.
 */

import { promises as fs } from "fs";
import path from "path";

export const JOB_TOMBSTONES_FILENAME = ".job-tombstones.json";

export interface JobTombstonesFile {
  removedJobIds: string[];
  /**
   * Subset of removedJobIds the user deleted on purpose, one job at a time.
   * Marks not listed here came with something else (an app delete, a synced
   * mark from another computer, an older build) and can be lifted when the
   * app that ships the job is updated.
   */
  deliberateJobIds?: string[];
  updatedAt: string;
}

function tombstonesPath(paprDir: string): string {
  return path.join(paprDir, "data", JOB_TOMBSTONES_FILENAME);
}

async function readTombstoneFile(
  paprDir: string,
): Promise<{ removed: Set<string>; deliberate: Set<string> }> {
  try {
    const parsed = JSON.parse(await fs.readFile(tombstonesPath(paprDir), "utf8")) as JobTombstonesFile;
    const clean = (ids: unknown) =>
      new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.trim() !== "") : []);
    return { removed: clean(parsed.removedJobIds), deliberate: clean(parsed.deliberateJobIds) };
  } catch {
    return { removed: new Set(), deliberate: new Set() };
  }
}

/** Job ids the user deleted on purpose (see JobTombstonesFile.deliberateJobIds). */
export async function readDeliberateJobTombstones(paprDir: string): Promise<Set<string>> {
  const { removed, deliberate } = await readTombstoneFile(paprDir);
  return new Set([...deliberate].filter((id) => removed.has(id)));
}

export async function readJobTombstones(paprDir: string): Promise<Set<string>> {
  try {
    const raw = await fs.readFile(tombstonesPath(paprDir), "utf8");
    const parsed = JSON.parse(raw) as JobTombstonesFile;
    if (!Array.isArray(parsed.removedJobIds)) {
      return new Set();
    }
    return new Set(parsed.removedJobIds.filter((id) => typeof id === "string" && id.trim()));
  } catch {
    return new Set();
  }
}

// Parallel deletes in one process read-modify-write the same file. Serialize
// per path so no update is lost and two writers never share a temp file.
const writeChains = new Map<string, Promise<void>>();

export async function addJobTombstones(
  paprDir: string,
  jobIds: string[],
  options?: { deliberate?: boolean },
): Promise<void> {
  const key = tombstonesPath(paprDir);
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(() => writeJobTombstones(paprDir, jobIds, options?.deliberate === true));
  writeChains.set(key, next);
  try {
    await next;
  } finally {
    if (writeChains.get(key) === next) writeChains.delete(key);
  }
}

/**
 * Remove job IDs from the tombstone list. Use only on explicit user intent to
 * have those jobs again: installing or updating an app that ships them. A
 * track install keeps the publisher's job IDs, so an earlier install of the
 * same app that was deleted left them tombstoned, and the reinstalled jobs
 * were dropped on the next reload with no error (the scheduler never fired).
 * Returns the IDs that were actually removed.
 */
export async function clearJobTombstones(
  paprDir: string,
  jobIds: string[],
): Promise<string[]> {
  const wanted = new Set(jobIds.map((id) => id.trim()).filter(Boolean));
  if (wanted.size === 0) {
    return [];
  }
  const key = tombstonesPath(paprDir);
  let cleared: string[] = [];
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      const { removed, deliberate } = await readTombstoneFile(paprDir);
      cleared = [...wanted].filter((id) => removed.has(id));
      if (cleared.length === 0) {
        return;
      }
      for (const id of cleared) {
        removed.delete(id);
        deliberate.delete(id);
      }
      await writeTombstoneSet(paprDir, removed, deliberate);
    });
  writeChains.set(key, next);
  try {
    await next;
  } finally {
    if (writeChains.get(key) === next) writeChains.delete(key);
  }
  return cleared;
}

async function writeJobTombstones(
  paprDir: string,
  jobIds: string[],
  deliberateDelete: boolean,
): Promise<void> {
  const incoming = jobIds.map((id) => id.trim()).filter(Boolean);
  if (incoming.length === 0) {
    return;
  }

  const { removed, deliberate } = await readTombstoneFile(paprDir);
  for (const id of incoming) {
    removed.add(id);
    if (deliberateDelete) deliberate.add(id);
  }

  await writeTombstoneSet(paprDir, removed, deliberate);
}

async function writeTombstoneSet(
  paprDir: string,
  existing: Set<string>,
  deliberate: Set<string>,
): Promise<void> {
  const target = tombstonesPath(paprDir);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const kept = [...deliberate].filter((id) => existing.has(id)).sort();
  const payload: JobTombstonesFile = {
    removedJobIds: [...existing].sort(),
    ...(kept.length > 0 ? { deliberateJobIds: kept } : {}),
    updatedAt: new Date().toISOString(),
  };
  // Atomic write: a crash mid-write must never leave a truncated file that
  // readJobTombstones() parses as "no tombstones" and resurrects every deleted job.
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await fs.rename(tmp, target);
}

/**
 * Get updates on a team copy: lift deleted marks on jobs the app still ships
 * when nobody deleted that job on purpose here. A deliberate delete is
 * recorded (deliberateJobIds) and also removes Jobs/{id}/ (moved to backups),
 * so a mark whose job folder is still in Jobs/ never came from deleting that
 * job: it was left by an older build, another computer, or an earlier copy.
 * Without this, those jobs drop out of the job list on every reload and Get
 * updates skips them.
 */
export async function liftStaleShippedJobTombstones(
  paprDir: string,
  shippedJobIds: readonly string[],
): Promise<string[]> {
  if (shippedJobIds.length === 0) return [];
  const { removed, deliberate } = await readTombstoneFile(paprDir);
  const stale: string[] = [];
  for (const id of shippedJobIds) {
    if (!removed.has(id) || deliberate.has(id)) continue;
    const folderKept = await fs
      .stat(path.join(paprDir, "Jobs", id, "job.json"))
      .then(() => true, () => false);
    if (folderKept) stale.push(id);
  }
  return stale.length > 0 ? clearJobTombstones(paprDir, stale) : [];
}

/** Job ids an app ships in a set of repo files: jobs/{id}/job.json declaring the app. */
export function shippedJobIdsInFiles(
  files: ReadonlyMap<string, string>,
  appId: string,
): string[] {
  const ids: string[] = [];
  for (const [rel, raw] of files) {
    const m = /^jobs\/([A-Za-z0-9_-]{1,64})\/job\.json$/.exec(rel);
    if (!m) continue;
    try {
      const job = JSON.parse(raw) as { id?: unknown; appIds?: unknown };
      if (job.id === m[1] && Array.isArray(job.appIds) && job.appIds.includes(appId)) ids.push(m[1]!);
    } catch {
      /* not a job definition */
    }
  }
  return ids.sort();
}
