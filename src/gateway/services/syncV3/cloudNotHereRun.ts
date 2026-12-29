/**
 * Runs "In your cloud" (see cloudNotHere.ts): lists the user's cloud apps and
 * jobs that aren't on this computer, installs one when the user asks, and on
 * the 5-minute tick raises one notice per new item so nothing made in the cloud
 * goes unseen. It never installs or runs anything by itself.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { getPaprRoot, isCloudAgentGatewayMode } from "../../../core/utils/paprRoot.js";
import { readActiveAppWorkspaceScope } from "../../../core/utils/appWorkspaceScope.js";
import { getPaprUserId } from "../../utils/paprUserId.js";
import {
  planCloudNotHere,
  planItemKeys,
  type CatalogAppLike,
  type CloudJobLike,
  type CloudJobSummary,
  type CloudNotHerePlan,
} from "./cloudNotHere.js";

const SEEN_FILE = ".cloud-not-here-seen.json";
const source = { type: "platform" as const, id: "cloud-sync", name: "Cloud sync" };

export interface CloudNotHereView extends CloudNotHerePlan {
  /** Installed from the cloud, still paused on this computer. */
  pausedJobs: Array<{ id: string; name: string; appTitle: string | null }>;
}

async function currentPlan(): Promise<CloudNotHerePlan | null> {
  const userId = getPaprUserId()?.trim();
  const namespaceId = readActiveAppWorkspaceScope()?.namespaceId;
  if (!userId || !namespaceId) return null;
  const { fetchCloudAccessibleApps } = await import("../cloudAgentGateway/cloudAppCatalog.js");
  const { fetchJobsIndexFromCloudDirect } = await import("./MetadataRegistryClient.js");
  const { getAppService } = await import("../AppService.js");
  const { getJobsService } = await import("../JobsService.js");
  const { readJobTombstones } = await import("../jobs/jobTombstones.js");
  const [catalog, cloudJobs] = await Promise.all([
    fetchCloudAccessibleApps(),
    fetchJobsIndexFromCloudDirect().catch(() => null),
  ]);
  return planCloudNotHere({
    userId,
    namespaceId,
    catalog: catalog as CatalogAppLike[],
    localAppIds: new Set((await getAppService().listApps()).map((a) => a.id)),
    cloudJobs: (cloudJobs ?? []) as CloudJobLike[],
    localJobIds: new Set((await getJobsService().listJobs()).map((j) => j.id)),
    deletedJobIds: await readJobTombstones(getPaprRoot()),
  });
}

export async function getCloudNotHereView(): Promise<CloudNotHereView | null> {
  const plan = await currentPlan();
  if (!plan) return null;
  const { readHeldJobIds } = await import("../jobs/heldJobs.js");
  const { getJobsService } = await import("../JobsService.js");
  const { getAppService } = await import("../AppService.js");
  const pausedJobs: CloudNotHereView["pausedJobs"] = [];
  for (const id of await readHeldJobIds(getPaprRoot())) {
    const job = await getJobsService().getJob(id);
    if (!job) continue;
    const app = job.appIds[0] ? await getAppService().getApp(job.appIds[0]) : null;
    pausedJobs.push({ id, name: job.name, appTitle: app?.title ?? null });
  }
  return { ...plan, pausedJobs };
}

async function pullWithNewJobs(appId: string): Promise<void> {
  const { getCloudSyncService } = await import("../cloudSync/cloudSyncSingleton.js");
  const token = (await getCloudSyncService()?.ensureFreshToken()) ?? null;
  const { pullAppFromCloud } = await import("./pullAppFromCloud.js");
  await pullAppFromCloud(appId, {
    token,
    waitForTurso: false,
    allowRecentSkip: false,
    preferCloudOverLocal: true,
    adoptNewJobs: true,
  });
}

/** The user chose Install on one of their cloud apps. Its jobs arrive paused. */
export async function installCloudApp(appId: string): Promise<{ ok: boolean; reason?: string }> {
  const plan = await currentPlan();
  if (!plan) return { ok: false, reason: "sign in to Papr first" };
  const entry = plan.apps.find((a) => a.appId === appId);
  if (!entry) return { ok: false, reason: "not one of your cloud apps missing here" };
  const { getAppService } = await import("../AppService.js");
  const app = await getAppService().adoptOwnCloudApp(entry);
  if (!app) return { ok: false, reason: "could not load its code" };
  await pullWithNewJobs(app.id);
  return { ok: true };
}

/** The user chose Install on a new job of an app already here (Get updates for that app). */
export async function installCloudJob(jobId: string): Promise<{ ok: boolean; reason?: string }> {
  const plan = await currentPlan();
  if (!plan) return { ok: false, reason: "sign in to Papr first" };
  const job = plan.jobs.find((j) => j.id === jobId);
  if (!job) return { ok: false, reason: "not one of your cloud jobs for an app here" };
  const { getAppService } = await import("../AppService.js");
  const appIds = new Set((await getAppService().listApps()).map((a) => a.id));
  const appId = job.appIds.find((id) => appIds.has(id));
  if (!appId) return { ok: false, reason: "its app isn't on this computer" };
  await pullWithNewJobs(appId);
  const { getJobsService } = await import("../JobsService.js");
  return (await getJobsService().getJob(jobId))
    ? { ok: true }
    : { ok: false, reason: "the app's update is waiting (local edits or conflicts); open the app and Get updates" };
}

/** Turn on a job installed from the cloud: it may now run on its schedule here. */
export async function turnOnHeldJob(jobId: string): Promise<boolean> {
  const { releaseHeldJob } = await import("../jobs/heldJobs.js");
  const released = await releaseHeldJob(getPaprRoot(), jobId);
  if (released) {
    await import("../JobsScheduler.js")
      .then(({ getJobsScheduler }) => getJobsScheduler().requestReschedule())
      .catch(() => undefined);
  }
  return released;
}

function jobLine(job: CloudJobSummary): string {
  const sched = job.schedule?.enabled ? " It's set to run on a schedule." : "";
  const where = job.runsInCloud ? " It runs in the cloud, not on this computer." : "";
  return `Made in ${job.madeIn}.${sched}${where} Check it's one you expected.`;
}

let inFlight: Promise<void> | null = null;

async function notifyNew(): Promise<void> {
  const plan = await currentPlan();
  if (!plan) return;
  const paprDir = getPaprRoot();
  const file = path.join(paprDir, "data", SEEN_FILE);
  let seen: Set<string> | null = null;
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as { keys?: unknown };
    seen = new Set(Array.isArray(parsed.keys) ? parsed.keys.filter((k): k is string => typeof k === "string") : []);
  } catch {
    seen = null;
  }
  const keys = planItemKeys(plan);
  const { tryNotify } = await import("../notifications/NoticeService.js");
  const open = { label: "Review", intent: "open" as const };
  if (seen === null) {
    // First check on this computer: one summary, not a notice per item.
    if (keys.length > 0) {
      tryNotify({
        key: "cloud.not-here:baseline",
        kind: "cloud.not_here",
        type: "event",
        level: "fyi",
        title: `${keys.length} of your apps and jobs are only in the cloud`,
        body: "Nothing was installed on this computer. See them in Apps → In your cloud.",
        source,
        owner: { kind: "account", id: "cloud-sync", name: "Cloud sync" },
        actions: [open],
      });
    }
  } else {
    for (const app of plan.apps) {
      if (seen.has(`app:${app.appId}`)) continue;
      tryNotify({
        key: `cloud.not-here:app:${app.appId}`,
        kind: "cloud.not_here",
        type: "event",
        level: "fyi",
        title: `New app in your cloud: ${app.name}`,
        body: `Not installed here.${app.jobs.length ? ` It has ${app.jobs.length} job(s).` : ""} Review it in Apps → In your cloud.`,
        source,
        owner: { kind: "account", id: "cloud-sync", name: "Cloud sync" },
        actions: [open],
      });
    }
    for (const job of [...plan.jobs, ...plan.apps.flatMap((a) => a.jobs)]) {
      if (seen.has(`job:${job.id}`)) continue;
      tryNotify({
        key: `cloud.not-here:job:${job.id}`,
        kind: "cloud.not_here",
        type: "event",
        level: "fyi",
        title: `New job in your cloud: ${job.name}`,
        body: jobLine(job),
        source,
        owner: { kind: "account", id: "jobs", name: "Jobs" },
        actions: [open],
      });
    }
  }
  const next = new Set([...(seen ?? []), ...keys]);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify({ keys: [...next].sort() }, null, 2)}\n`, "utf8");
}

/** Read-only check on the sync tick. One at a time; callers never wait on it. */
export function checkCloudNotHere(): Promise<void> {
  if (isCloudAgentGatewayMode()) return Promise.resolve();
  if (inFlight) return inFlight;
  inFlight = notifyNew()
    .catch((err: unknown) => {
      console.warn("[CloudNotHere] check failed:", (err as Error).message?.slice(0, 160));
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}
