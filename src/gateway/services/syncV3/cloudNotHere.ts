/**
 * "In your cloud": the user's own apps and jobs that exist in the cloud but not
 * on this computer. Made in Claude (MCP), on apps.papr.ai, by cloud Pen, or on
 * another of the user's computers.
 *
 * Nothing here installs or runs by itself. A job on the desktop runs with the
 * user's files, keychain, local vault and browser sessions, so anything that can
 * create a job under the account (a leaked token, a hijacked Claude connection)
 * must not get code onto this Mac unseen. The user reviews and installs; jobs
 * installed this way stay paused here until turned on (jobs/heldJobs.ts).
 *
 * This module only decides what to list (pure, tested). cloudNotHereRun.ts
 * fetches, installs on request, and raises one notice per new item.
 */

export interface CatalogAppLike {
  appId: string;
  namespaceId?: string;
  publisherUserId?: string | null;
  name?: string | null;
  description?: string | null;
  icon?: string | null;
  updatedAt?: string | null;
  slug?: string;
}

export interface CloudJobLike {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  appIds?: unknown;
  origin?: unknown;
  createdAt?: unknown;
  command?: unknown;
  schedule?: unknown;
  requiredKeys?: unknown;
  executionCapability?: unknown;
}

export interface CloudJobSummary {
  id: string;
  name: string;
  type: string;
  /** Where it was made, in plain words ("Claude", "the cloud"). */
  madeIn: string;
  createdAt: string | null;
  /** "Every day at 07:00" style is the UI's job; this is the raw schedule. */
  schedule: { enabled: boolean; cron?: string; intervalMs?: number; atTime?: string; timezone?: string } | null;
  requiredKeys: string[];
  /** First 300 chars: enough to see what it runs. */
  command: string;
  runsInCloud: boolean;
  appIds: string[];
}

export interface CloudAppNotHere {
  appId: string;
  name: string;
  description: string;
  icon: string | null;
  updatedAt: string | null;
  jobs: CloudJobSummary[];
}

export interface CloudNotHerePlan {
  /** Own apps in this workspace that this computer doesn't have, with their jobs. */
  apps: CloudAppNotHere[];
  /** New jobs of apps already on this computer. */
  jobs: CloudJobSummary[];
}

/**
 * Chat plumbing, not automations: delegation records, app-agent chats and the
 * workspace chat agent. They never run on a schedule, so they aren't listed.
 */
function isInternalJob(job: CloudJobLike): boolean {
  const id = str(job.id);
  return job.type === "subagent" || id.startsWith("workspace-chat");
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function summarizeCloudJob(job: CloudJobLike): CloudJobSummary | null {
  const id = str(job.id);
  if (!id) return null;
  const sched = job.schedule && typeof job.schedule === "object" ? (job.schedule as Record<string, unknown>) : null;
  return {
    id,
    name: str(job.name) || id,
    type: str(job.type) || "job",
    madeIn: job.origin === "mcp" ? "Claude" : "the cloud",
    createdAt: str(job.createdAt) || null,
    schedule: sched
      ? {
          enabled: sched.enabled === true,
          ...(typeof sched.cron === "string" ? { cron: sched.cron } : {}),
          ...(typeof sched.intervalMs === "number" ? { intervalMs: sched.intervalMs } : {}),
          ...(typeof sched.atTime === "string" ? { atTime: sched.atTime } : {}),
          ...(typeof sched.timezone === "string" ? { timezone: sched.timezone } : {}),
        }
      : null,
    requiredKeys: Array.isArray(job.requiredKeys)
      ? job.requiredKeys.map((k) => (typeof k === "string" ? k : str((k as { name?: unknown })?.name))).filter(Boolean)
      : [],
    command: str(job.command).slice(0, 300),
    runsInCloud: job.executionCapability === "cloud-preferred",
    appIds: Array.isArray(job.appIds) ? job.appIds.filter((a): a is string => typeof a === "string") : [],
  };
}

export function planCloudNotHere(input: {
  userId: string;
  namespaceId: string;
  catalog: readonly CatalogAppLike[];
  localAppIds: ReadonlySet<string>;
  /** The user's own jobs index (GET /v1/cloud/metadata/jobs is per user). */
  cloudJobs: readonly CloudJobLike[];
  localJobIds: ReadonlySet<string>;
  /** Jobs deleted here: not listed again. */
  deletedJobIds: ReadonlySet<string>;
}): CloudNotHerePlan {
  const apps = new Map<string, CloudAppNotHere>();
  for (const app of input.catalog) {
    if (!app.appId || app.publisherUserId !== input.userId) continue;
    if (app.namespaceId !== input.namespaceId || input.localAppIds.has(app.appId)) continue;
    apps.set(app.appId, {
      appId: app.appId,
      name: app.name || app.slug || app.appId,
      description: app.description ?? "",
      icon: app.icon ?? null,
      updatedAt: app.updatedAt ?? null,
      jobs: [],
    });
  }

  // The jobs index is per user across every workspace and computer, so a job is
  // only listed through an app: one here, or one of the apps listed above.
  // Jobs tied to no app here aren't listed (they may belong to another workspace).
  const jobs: CloudJobSummary[] = [];
  for (const raw of input.cloudJobs) {
    if (isInternalJob(raw)) continue;
    const job = summarizeCloudJob(raw);
    if (!job || input.localJobIds.has(job.id) || input.deletedJobIds.has(job.id)) continue;
    const pending = job.appIds.map((id) => apps.get(id)).find(Boolean);
    if (pending) pending.jobs.push(job);
    else if (job.appIds.some((id) => input.localAppIds.has(id))) jobs.push(job);
  }

  const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);
  return {
    apps: [...apps.values()].sort(byName),
    jobs: jobs.sort(byName),
  };
}

/** Every item id in a plan, for "seen" tracking (apps as app:<id>, jobs as job:<id>). */
export function planItemKeys(plan: CloudNotHerePlan): string[] {
  return [
    ...plan.apps.flatMap((a) => [`app:${a.appId}`, ...a.jobs.map((j) => `job:${j.id}`)]),
    ...plan.jobs.map((j) => `job:${j.id}`),
  ];
}
