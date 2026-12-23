/**
 * Resolve job folders that belong to a mini-app for cloud sync.
 */

import * as fs from "fs";
import * as path from "path";
import { parseDataSourcesFile } from "../appDataSources.js";
import { jobBelongsToApp, STANDALONE_APP_ID } from "../jobs/appIds.js";
import { readDerivedFromFile } from "./jsonFileCache.js";

interface JobIndexEntry {
  id: string;
  appIds?: string[];
  dependsOn?: Array<{ jobId: string }>;
  runtimeCalls?: string[];
}

interface JobJsonEntry {
  id?: string;
  dependsOn?: Array<{ jobId: string }>;
  runtimeCalls?: string[];
}

const NO_JOB_IDS: readonly string[] = Object.freeze([]);
const NO_JOBS_INDEX: readonly JobIndexEntry[] = Object.freeze([]);

function readJobsIndex(paprDir: string): readonly JobIndexEntry[] {
  return readDerivedFromFile(
    path.join(paprDir, "data", "jobs.json"),
    "jobsIndex",
    (raw) => {
      const parsed = JSON.parse(raw) as { jobs?: JobIndexEntry[] } | JobIndexEntry[];
      return Object.freeze(Array.isArray(parsed) ? parsed : parsed.jobs ?? []);
    },
    NO_JOBS_INDEX,
  );
}

function readJobJson(paprDir: string, jobId: string): JobJsonEntry | null {
  return readDerivedFromFile<JobJsonEntry | null>(
    path.join(paprDir, "Jobs", jobId, "job.json"),
    "jobJson",
    (raw) => JSON.parse(raw) as JobJsonEntry,
    null,
  );
}

function readAgentChatJobId(paprDir: string, appId: string): string | null {
  return readDerivedFromFile<string | null>(
    path.join(paprDir, "apps", appId, "metadata.json"),
    "agentChatJobId",
    (raw) => {
      const parsed = JSON.parse(raw) as { agentChatJobId?: string };
      const jobId = parsed.agentChatJobId?.trim();
      return jobId && jobId.length > 0 ? jobId : null;
    },
    null,
  );
}

function readDataSourceJobIds(paprDir: string, appId: string): readonly string[] {
  return readDerivedFromFile<readonly string[]>(
    path.join(paprDir, "apps", appId, "data-sources.json"),
    "dataSourceJobIds",
    (raw) =>
      Object.freeze(
        parseDataSourcesFile(raw)
          .sources.map((source) => source.jobId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    NO_JOB_IDS,
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Job ids this computer deleted (data/.job-tombstones.json). */
function readTombstonedJobIds(paprDir: string): ReadonlySet<string> {
  return readDerivedFromFile<ReadonlySet<string>>(
    path.join(paprDir, "data", ".job-tombstones.json"),
    "jobTombstones",
    (raw) => {
      const ids = (JSON.parse(raw) as { removedJobIds?: unknown }).removedJobIds;
      return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
    },
    new Set<string>(),
  );
}

function isTrackCopy(paprDir: string, appId: string): boolean {
  return readDerivedFromFile<boolean>(
    path.join(paprDir, "apps", appId, "papr-cloud-lineage.json"),
    "lineageIsTrack",
    (raw) => (JSON.parse(raw) as { mode?: string }).mode === "track",
    false,
  );
}

const shippedDirCache = new Map<string, { signature: string; ids: readonly string[] }>();

/**
 * Jobs the app ships in its own jobs/ folder: jobs/{id}/job.json whose id is
 * the folder name and whose appIds include the app. For a team copy this is
 * what the publisher says belongs to the app, whatever the local job list says.
 */
export function readAppShippedJobIds(paprDir: string, appId: string): readonly string[] {
  const dir = path.join(paprDir, "apps", appId, "jobs");
  let signature: string;
  try {
    const st = fs.statSync(dir, { bigint: true });
    signature = `${st.mtimeNs}:${st.ino}`;
  } catch {
    shippedDirCache.delete(dir);
    return NO_JOB_IDS;
  }
  let entry = shippedDirCache.get(dir);
  if (!entry || entry.signature !== signature) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => UUID_RE.test(n));
    } catch {
      names = [];
    }
    entry = { signature, ids: Object.freeze(names.sort()) };
    if (shippedDirCache.size > 2_000) shippedDirCache.clear();
    shippedDirCache.set(dir, entry);
  }
  return entry.ids.filter((jobId) => {
    const declared = readDerivedFromFile<{ id?: string; appIds?: string[] } | null>(
      path.join(dir, jobId, "job.json"),
      "shippedJobJson",
      (raw) => JSON.parse(raw) as { id?: string; appIds?: string[] },
      null,
    );
    return declared?.id === jobId && Array.isArray(declared.appIds) && declared.appIds.includes(appId);
  });
}

/** Registry dbIds linked in app data-sources (require databases.json on web). */
export function readDataSourceRegistryDbIds(paprDir: string, appId: string): string[] {
  const cached = readDerivedFromFile<readonly string[]>(
    path.join(paprDir, "apps", appId, "data-sources.json"),
    "dataSourceRegistryDbIds",
    (raw) => {
      const dbIds = new Set<string>();
      for (const source of parseDataSourcesFile(raw).sources) {
        if (source.dbId?.trim()) {
          dbIds.add(source.dbId.trim());
        }
      }
      return Object.freeze([...dbIds].sort());
    },
    NO_JOB_IDS,
  );
  return [...cached];
}

/** Git-relative paths to upload so apps.papr.ai can serve this app. */
export function resolveAppCloudSyncRelativePaths(
  _paprDir: string,
  appId: string,
): string[] {
  // App source via app-repo writer; jobs/databases metadata via Mongo (Phase 4.6).
  return [path.join("apps", appId)];
}

function expandJobPipeline(paprDir: string, seedJobIds: readonly string[]): string[] {
  const visited = new Set<string>();
  const queue = [...seedJobIds];

  while (queue.length > 0) {
    const jobId = queue.pop()!;
    if (visited.has(jobId)) continue;
    visited.add(jobId);

    const jobJson = readJobJson(paprDir, jobId);
    if (!jobJson) continue;

    for (const dep of jobJson.dependsOn ?? []) {
      if (dep.jobId && !visited.has(dep.jobId)) {
        queue.push(dep.jobId);
      }
    }
    for (const calleeId of jobJson.runtimeCalls ?? []) {
      if (calleeId && !visited.has(calleeId)) {
        queue.push(calleeId);
      }
    }
  }

  return [...visited];
}

/**
 * Job IDs linked to an app via data-sources, appIds, and dependency/runtime chains.
 *
 * A team copy (track) also owns every job its app ships in jobs/, and so does
 * a publisher checkout (sourceAppId): the local job list is a cache that can
 * miss them. Jobs this computer deleted are left out.
 */
export function resolveAppDependentJobIds(
  paprDir: string,
  appId: string,
  options?: { sourceAppId?: string },
): string[] {
  const resolveAppId = options?.sourceAppId ?? appId;
  const jobIds = new Set<string>(readDataSourceJobIds(paprDir, resolveAppId));

  if (options?.sourceAppId || isTrackCopy(paprDir, resolveAppId)) {
    const deleted = readTombstonedJobIds(paprDir);
    for (const jobId of readAppShippedJobIds(paprDir, resolveAppId)) {
      if (!deleted.has(jobId)) jobIds.add(jobId);
    }
  }

  const agentChatJobId = readAgentChatJobId(paprDir, resolveAppId);
  if (agentChatJobId) {
    jobIds.add(agentChatJobId);
  }

  for (const job of readJobsIndex(paprDir)) {
    if (!job.id) continue;
    if (jobBelongsToApp(job.appIds, resolveAppId)) {
      jobIds.add(job.id);
    }
  }

  const expanded = expandJobPipeline(paprDir, [...jobIds]);
  return expanded.filter((jobId) => jobId !== STANDALONE_APP_ID).sort();
}

/** Canonical git-relative path for a job folder. */
export function jobRelativePath(jobId: string): string {
  return path.join("Jobs", jobId);
}
