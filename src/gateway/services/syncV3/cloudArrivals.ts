/**
 * Bring apps and jobs made in the cloud onto this computer.
 *
 * Claude (MCP), apps.papr.ai and cloud Pen create apps and jobs that live only in
 * the user's app repos and cloud jobs index. The desktop pushed its own state up
 * but never asked what exists up there, so those apps and jobs stayed invisible
 * here: you could not see, edit or stop them from Papr Work.
 *
 * This module decides what to bring down (pure, tested). cloudArrivalsRun.ts does it.
 *
 * Apps: the user's own published apps in the active workspace that this computer
 * does not have. The first time a computer checks, apps already missing are only
 * recorded and listed in one notice: they may be apps deleted here before this
 * check existed, and bringing them back unasked would undo that. Any app that
 * shows up after that is brought down. Deleting an app here records it as
 * declined so it never comes back.
 *
 * Jobs: jobs in the cloud index whose app is on this computer but which are not
 * registered here. Getting the app's updates adopts them (adoptPulledJobs.ts),
 * which already skips jobs deleted here on purpose.
 */
import { promises as fs } from "node:fs";
import path from "node:path";

export const CLOUD_ARRIVALS_STATE_FILE = ".cloud-arrivals.json";

export interface CloudArrivalsState {
  /** Set once the first check ran on this computer. */
  baselineAt?: string;
  /** Own cloud apps not brought here: missing at baseline, or deleted here. */
  declinedAppIds: string[];
}

export interface CatalogAppLike {
  appId: string;
  namespaceId?: string;
  publisherUserId?: string | null;
  name?: string | null;
  slug?: string;
}

export interface CloudJobLike {
  id?: unknown;
  name?: unknown;
  appIds?: unknown;
}

export interface ArrivalsPlan {
  /** Bring these apps down now. */
  pullApps: CatalogAppLike[];
  /** Missing at the first check: recorded as declined and listed once. */
  baselineMissing: CatalogAppLike[];
  /** Local apps whose cloud jobs are not registered here: get their updates. */
  refreshAppIds: string[];
}

export function planCloudArrivals(input: {
  userId: string;
  namespaceId: string;
  catalog: readonly CatalogAppLike[];
  localAppIds: ReadonlySet<string>;
  cloudJobs: readonly CloudJobLike[];
  localJobIds: ReadonlySet<string>;
  deletedJobIds: ReadonlySet<string>;
  state: CloudArrivalsState;
}): ArrivalsPlan {
  const declined = new Set(input.state.declinedAppIds);
  const missing = input.catalog.filter(
    (app) =>
      typeof app.appId === "string" &&
      app.appId !== "" &&
      app.publisherUserId === input.userId &&
      app.namespaceId === input.namespaceId &&
      !input.localAppIds.has(app.appId) &&
      !declined.has(app.appId),
  );
  const firstCheck = !input.state.baselineAt;

  const refresh = new Set<string>();
  for (const job of input.cloudJobs) {
    if (typeof job.id !== "string" || !job.id) continue;
    if (input.localJobIds.has(job.id) || input.deletedJobIds.has(job.id))
      continue;
    if (!Array.isArray(job.appIds)) continue;
    for (const appId of job.appIds) {
      if (typeof appId === "string" && input.localAppIds.has(appId))
        refresh.add(appId);
    }
  }

  return {
    pullApps: firstCheck ? [] : missing,
    baselineMissing: firstCheck ? missing : [],
    refreshAppIds: [...refresh].sort(),
  };
}

function statePath(paprDir: string): string {
  return path.join(paprDir, "data", CLOUD_ARRIVALS_STATE_FILE);
}

export async function readCloudArrivalsState(
  paprDir: string,
): Promise<CloudArrivalsState> {
  try {
    const parsed = JSON.parse(
      await fs.readFile(statePath(paprDir), "utf8"),
    ) as Partial<CloudArrivalsState>;
    const ids = Array.isArray(parsed.declinedAppIds)
      ? parsed.declinedAppIds.filter(
          (id): id is string => typeof id === "string" && id !== "",
        )
      : [];
    return {
      ...(typeof parsed.baselineAt === "string"
        ? { baselineAt: parsed.baselineAt }
        : {}),
      declinedAppIds: ids,
    };
  } catch {
    return { declinedAppIds: [] };
  }
}

export async function writeCloudArrivalsState(
  paprDir: string,
  state: CloudArrivalsState,
): Promise<void> {
  const file = statePath(paprDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
}

/** Never bring this app back to this computer (it was deleted here). */
export async function declineCloudApp(
  paprDir: string,
  appId: string,
): Promise<void> {
  const state = await readCloudArrivalsState(paprDir);
  if (state.declinedAppIds.includes(appId)) return;
  await writeCloudArrivalsState(paprDir, {
    ...state,
    declinedAppIds: [...state.declinedAppIds, appId],
  });
}

/** The user asked for it: bring it down even if it was declined before. */
export async function undeclineCloudApp(
  paprDir: string,
  appId: string,
): Promise<void> {
  const state = await readCloudArrivalsState(paprDir);
  if (!state.declinedAppIds.includes(appId)) return;
  await writeCloudArrivalsState(paprDir, {
    ...state,
    declinedAppIds: state.declinedAppIds.filter((id) => id !== appId),
  });
}
