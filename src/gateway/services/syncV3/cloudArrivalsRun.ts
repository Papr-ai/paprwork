/**
 * Runs the cloud arrivals check (see cloudArrivals.ts) on the periodic pull tick:
 * brings the user's own cloud-made apps here under their own ids, adopts cloud-made
 * jobs of apps already here, and raises one notice per arrival so nothing made in
 * the cloud runs unseen. Best-effort: a failure is logged and retried next tick.
 */
import {
  getPaprRoot,
  isCloudAgentGatewayMode,
} from "../../../core/utils/paprRoot.js";
import { readActiveAppWorkspaceScope } from "../../../core/utils/appWorkspaceScope.js";
import { getPaprUserId } from "../../utils/paprUserId.js";
import {
  planCloudArrivals,
  readCloudArrivalsState,
  writeCloudArrivalsState,
  type CatalogAppLike,
  type CloudJobLike,
} from "./cloudArrivals.js";

let inFlight: Promise<void> | null = null;

const source = {
  type: "platform" as const,
  id: "cloud-sync",
  name: "Cloud sync",
};

function jobOriginLabel(job: CloudJobLike | undefined): string {
  const origin = (job as { origin?: unknown } | undefined)?.origin;
  return origin === "mcp" ? "Made in Claude" : "Made in the cloud";
}

async function notify(
  input: Parameters<
    typeof import("../notifications/NoticeService.js").tryNotify
  >[0],
) {
  await import("../notifications/NoticeService.js")
    .then(({ tryNotify }) => tryNotify(input))
    .catch(() => undefined);
}

async function pullApp(appId: string, manual: boolean): Promise<void> {
  const { getCloudSyncService } =
    await import("../cloudSync/cloudSyncSingleton.js");
  const token = (await getCloudSyncService()?.ensureFreshToken()) ?? null;
  const { pullAppFromCloud } = await import("./pullAppFromCloud.js");
  await pullAppFromCloud(appId, {
    token,
    waitForTurso: false,
    allowRecentSkip: false,
    // A newly arrived app has nothing local to protect; an app already here keeps
    // the automatic rule (wait while its local edits are uploading).
    preferCloudOverLocal: manual,
  });
}

async function runOnce(): Promise<void> {
  const userId = getPaprUserId()?.trim();
  const namespaceId = readActiveAppWorkspaceScope()?.namespaceId;
  if (!userId || !namespaceId) return;
  const paprDir = getPaprRoot();

  const { fetchCloudAccessibleApps } =
    await import("../cloudAgentGateway/cloudAppCatalog.js");
  const { fetchJobsIndexFromCloudDirect } =
    await import("./MetadataRegistryClient.js");
  const { getAppService } = await import("../AppService.js");
  const { getJobsService } = await import("../JobsService.js");
  const { readJobTombstones } = await import("../jobs/jobTombstones.js");

  const [catalog, cloudJobs] = await Promise.all([
    fetchCloudAccessibleApps(),
    fetchJobsIndexFromCloudDirect().catch(() => null),
  ]);
  const appService = getAppService();
  const jobsService = getJobsService();
  const localAppIds = new Set((await appService.listApps()).map((a) => a.id));
  const jobsBefore = new Set((await jobsService.listJobs()).map((j) => j.id));
  const state = await readCloudArrivalsState(paprDir);

  const plan = planCloudArrivals({
    userId,
    namespaceId,
    catalog: catalog as CatalogAppLike[],
    localAppIds,
    cloudJobs: (cloudJobs ?? []) as CloudJobLike[],
    localJobIds: jobsBefore,
    deletedJobIds: await readJobTombstones(paprDir),
    state,
  });

  if (!state.baselineAt) {
    await writeCloudArrivalsState(paprDir, {
      baselineAt: new Date().toISOString(),
      declinedAppIds: [
        ...state.declinedAppIds,
        ...plan.baselineMissing.map((a) => a.appId),
      ],
    });
    if (plan.baselineMissing.length > 0) {
      const names = plan.baselineMissing.map(
        (a) => a.name || a.slug || a.appId,
      );
      await notify({
        key: "cloud.arrivals:baseline",
        kind: "cloud.apps_elsewhere",
        type: "event",
        level: "fyi",
        title: `${names.length} of your apps are only in the cloud`,
        body:
          `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}. ` +
          "They weren't brought to this computer in case you deleted them here. Ask Pen to bring one here.",
        source,
        owner: { kind: "account", id: "cloud-sync", name: "Cloud sync" },
      });
    }
  }

  const arrivedAppIds = new Set<string>();
  for (const entry of plan.pullApps) {
    const app = await appService.adoptOwnCloudApp(entry);
    if (!app) continue;
    arrivedAppIds.add(app.id);
    await pullApp(app.id, true).catch((err: unknown) =>
      console.warn(
        `[CloudArrivals] ${app.id}: jobs/data not pulled yet:`,
        (err as Error).message,
      ),
    );
    console.log(
      `[CloudArrivals] Brought cloud app here: ${app.title} (${app.id})`,
    );
    await notify({
      key: `cloud.arrived:app:${app.id}`,
      kind: "cloud.app_arrived",
      type: "event",
      level: "fyi",
      title: `New app from the cloud: ${app.title}`,
      body: "Made outside this computer (Claude, the web or cloud Pen). It's in your apps now.",
      source,
      owner: { kind: "app", id: app.id, name: app.title },
      actions: [{ label: "Open", intent: "open" }],
    });
  }

  for (const appId of plan.refreshAppIds) {
    if (arrivedAppIds.has(appId)) continue;
    await pullApp(appId, false).catch((err: unknown) =>
      console.warn(
        `[CloudArrivals] ${appId}: cloud jobs not pulled yet:`,
        (err as Error).message,
      ),
    );
  }

  if (arrivedAppIds.size === 0 && plan.refreshAppIds.length === 0) return;
  const cloudById = new Map(
    (cloudJobs ?? []).map((j) => [
      String((j as CloudJobLike).id),
      j as CloudJobLike,
    ]),
  );
  for (const job of await jobsService.listJobs()) {
    if (jobsBefore.has(job.id)) continue;
    const cloud = cloudById.get(job.id);
    const appId = job.appIds.find(
      (id) => localAppIds.has(id) || arrivedAppIds.has(id),
    );
    const app = appId ? await appService.getApp(appId) : null;
    const scheduled = job.schedule?.enabled ? " It runs on a schedule." : "";
    console.log(
      `[CloudArrivals] Registered cloud job: ${job.name} (${job.id})`,
    );
    await notify({
      key: `cloud.arrived:job:${job.id}`,
      kind: "cloud.job_arrived",
      type: "event",
      level: "fyi",
      title: `New job from the cloud: ${job.name}`,
      body: `${jobOriginLabel(cloud)}${app ? ` for ${app.title}` : ""}.${scheduled} Check it's one you expected.`,
      source,
      owner: app
        ? { kind: "app", id: app.id, name: app.title }
        : { kind: "account", id: "jobs", name: "Jobs" },
    });
  }
}

/**
 * The user asked for one of their cloud apps on this computer (from the "only in
 * the cloud" notice, or after deleting it here). Lifts the decline and brings it.
 */
export async function bringCloudAppHere(
  appId: string,
): Promise<{ ok: boolean; reason?: string }> {
  const userId = getPaprUserId()?.trim();
  const namespaceId = readActiveAppWorkspaceScope()?.namespaceId;
  if (!userId || !namespaceId)
    return { ok: false, reason: "sign in to Papr first" };
  const { fetchCloudAccessibleApps } =
    await import("../cloudAgentGateway/cloudAppCatalog.js");
  const entry = (await fetchCloudAccessibleApps()).find(
    (a) =>
      a.appId === appId &&
      a.publisherUserId === userId &&
      a.namespaceId === namespaceId,
  );
  if (!entry)
    return { ok: false, reason: "not one of your apps in this workspace" };
  const { undeclineCloudApp } = await import("./cloudArrivals.js");
  await undeclineCloudApp(getPaprRoot(), appId);
  const { getAppService } = await import("../AppService.js");
  const app = await getAppService().adoptOwnCloudApp(entry);
  if (!app) return { ok: false, reason: "could not load its code" };
  await pullApp(app.id, true);
  return { ok: true };
}

/** One check at a time; callers never wait on or fail because of it. */
export function checkCloudArrivals(): Promise<void> {
  if (isCloudAgentGatewayMode()) return Promise.resolve();
  if (inFlight) return inFlight;
  inFlight = runOnce()
    .catch((err: unknown) => {
      console.warn(
        "[CloudArrivals] check failed:",
        (err as Error).message?.slice(0, 160),
      );
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}
