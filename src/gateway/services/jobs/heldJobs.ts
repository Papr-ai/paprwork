/**
 * Jobs installed from the cloud stay paused on this computer until the user
 * turns them on ("In your cloud" in Apps). Held jobs never start by themselves
 * here: not on their schedule, not from a dependency, not when the cloud asks
 * this Mac to run them. The user can still run one by hand.
 *
 * Local only (data/.held-jobs.json, never synced): pausing here must not turn
 * the schedule off in the cloud or on the user's other computers.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

export const HELD_JOBS_FILE = ".held-jobs.json";

let cache: { dir: string; ids: Set<string> } | null = null;

function filePath(paprDir: string): string {
  return path.join(paprDir, "data", HELD_JOBS_FILE);
}

export async function readHeldJobIds(paprDir: string): Promise<Set<string>> {
  if (cache?.dir === paprDir) return cache.ids;
  let ids = new Set<string>();
  try {
    const parsed = JSON.parse(await fs.readFile(filePath(paprDir), "utf8")) as { jobIds?: unknown };
    if (Array.isArray(parsed.jobIds)) {
      ids = new Set(parsed.jobIds.filter((id): id is string => typeof id === "string" && id !== ""));
    }
  } catch {
    // no file: nothing held
  }
  cache = { dir: paprDir, ids };
  return ids;
}

async function write(paprDir: string, ids: Set<string>): Promise<void> {
  const file = filePath(paprDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify({ jobIds: [...ids].sort() }, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
  cache = { dir: paprDir, ids };
}

export async function holdJobs(paprDir: string, jobIds: readonly string[]): Promise<void> {
  const ids = new Set(await readHeldJobIds(paprDir));
  for (const id of jobIds) if (id) ids.add(id);
  await write(paprDir, ids);
}

export async function releaseHeldJob(paprDir: string, jobId: string): Promise<boolean> {
  const ids = new Set(await readHeldJobIds(paprDir));
  if (!ids.delete(jobId)) return false;
  await write(paprDir, ids);
  return true;
}

export async function isJobHeld(paprDir: string, jobId: string): Promise<boolean> {
  return (await readHeldJobIds(paprDir)).has(jobId);
}

/** @internal tests */
export function resetHeldJobsCacheForTests(): void {
  cache = null;
}
