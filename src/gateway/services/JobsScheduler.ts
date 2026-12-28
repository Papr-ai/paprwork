import { getJobsService, JobsService } from "./JobsService.js";
import type {
  JobRecord,
  JobSchedule,
  JobScheduleState,
} from "./jobs/types.js";
import { getGatewayTelemetry } from "./gatewayTelemetry.js";
import {
  computeInitialNextRunAt,
  computeNextRunAtAfterSlot,
  msUntilSoonestNextRun,
} from "./jobs/scheduleEngine.js";
import {
  isCloudSchedulerAuthoritative,
  isJobDeferredToCloudScheduler,
  shouldDesktopSchedulerRunJob,
} from "../utils/cloudSchedulerAuthority.js";
import {
  releaseSchedulerRunLease,
  tryAcquireSchedulerRunLease,
} from "./jobs/jobSchedulerRunLease.js";
import {
  buildParkedJobPatch,
  clearPermanentFailureStreak,
  isUnusableDatabaseError,
  resolveScheduleFailureOutcome,
} from "./jobs/schedulePark.js";
import { PhaseTimer } from "../utils/phaseTiming.js";

let jobsSchedulerInstance: JobsScheduler | null = null;

export class JobsScheduler {
  private static readonly BACKUP_POLL_MS = 60_000;
  private static readonly WAKE_MIN_MS = 250;
  /** Below setTimeout's 2^31-1 ms limit. */
  private static readonly WAKE_MAX_MS = 24 * 60 * 60 * 1000;
  private static readonly LEASE_BACKOFF_BASE_MS = 30_000;
  private static readonly LEASE_BACKOFF_MAX_MS = 5 * 60_000;

  private backupTimer: ReturnType<typeof setInterval> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private runningLeases: Set<string> = new Set();
  /**
   * Jobs whose last lease call got no answer (429, 5xx, offline), keyed by job
   * id and tied to the slot (dueAt) it was for, so the next slot starts fresh.
   */
  private leaseBackoff: Map<string, { dueAt: string; until: number; failures: number }> =
    new Map();
  /** After a 429 the server asked every caller to wait: no lease calls until then. */
  private leasePausedUntil = 0;
  private stopped = false;
  private inflightTicks: Set<Promise<void>> = new Set();

  start(): void {
    if (this.backupTimer) {
      return;
    }
    this.stopped = false;
    this.backupTimer = setInterval(() => {
      void this.trackedTick();
    }, JobsScheduler.BACKUP_POLL_MS);
    void this.trackedTick();
    console.log("[JobsScheduler] Started (wake + backup poll)");
  }

  /** Call after job schedule mutations so the next `setTimeout` wake is refreshed. */
  requestReschedule(): void {
    void this.trackedTick();
  }

  async tickNow(): Promise<void> {
    await this.trackedTick();
  }

  /** Resolves once every tick already started has finished (used after stop()). */
  async drain(): Promise<void> {
    while (this.inflightTicks.size > 0) {
      await Promise.allSettled([...this.inflightTicks]);
    }
  }

  private trackedTick(): Promise<void> {
    const p = this.tick().finally(() => {
      this.inflightTicks.delete(p);
    });
    this.inflightTicks.add(p);
    return p;
  }

  stop(): void {
    this.stopped = true;
    if (this.backupTimer) {
      clearInterval(this.backupTimer);
      this.backupTimer = null;
    }
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    console.log("[JobsScheduler] Stopped");
  }

  /** When this job may next ask for a lease, if it is waiting. */
  private earliestLeaseAttemptAt(jobId: string): number | undefined {
    const until = Math.max(this.leasePausedUntil, this.leaseBackoff.get(jobId)?.until ?? 0);
    return until > 0 ? until : undefined;
  }

  /** No answer from the lease service: wait 30s, 60s, ... up to 5 min for this slot. */
  private backOffLease(jobId: string, dueAt: string, retryAfterMs?: number): void {
    const prev = this.leaseBackoff.get(jobId);
    const failures = prev && prev.dueAt === dueAt ? prev.failures + 1 : 1;
    const delay = Math.min(
      JobsScheduler.LEASE_BACKOFF_BASE_MS * 2 ** (failures - 1),
      JobsScheduler.LEASE_BACKOFF_MAX_MS,
    );
    const now = Date.now();
    this.leaseBackoff.set(jobId, {
      dueAt,
      failures,
      until: now + Math.max(delay, retryAfterMs ?? 0),
    });
    if (retryAfterMs) {
      this.leasePausedUntil = Math.max(this.leasePausedUntil, now + retryAfterMs);
    }
  }

  /** Move past a slot another runner holds, without recording a local trigger. */
  private async skipSlotHeldElsewhere(jobId: string, dueAt: string): Promise<void> {
    const jobsService = getJobsService();
    try {
      const latest = await jobsService.getJob(jobId);
      if (
        latest?.schedule?.enabled &&
        latest.schedule &&
        latest.scheduleState?.nextRunAt === dueAt
      ) {
        await this.patchNextRun(latest, latest.schedule, dueAt, new Date().toISOString(), {
          lastTriggeredAt: latest.scheduleState?.lastTriggeredAt,
        });
      }
    } catch (error) {
      console.error(`[JobsScheduler] Failed to skip slot held elsewhere for ${jobId}:`, error);
      this.backOffLease(jobId, dueAt);
    }
  }

  private getLeaseKey(jobId: string): string {
    return `schedule:${jobId}`;
  }

  private async patchNextRun(
    job: JobRecord,
    schedule: JobSchedule,
    scheduledDueAt: string,
    triggeredAt: string,
    /** Merged over the carried-forward schedule state (failure streak, etc.). */
    scheduleStatePatch: Partial<JobScheduleState> = {},
  ): Promise<void> {
    const jobsService = getJobsService();
    const now = new Date();
    if (schedule.intervalMs && schedule.intervalMs > 0) {
      // Anchor on the scheduled due time, not on now, so intervals stay on
      // their grid — but step far enough to land in the future (see
      // computeNextRunAtAfterSlot).
      const anchor = new Date(scheduledDueAt);
      const nextRunAt = computeNextRunAtAfterSlot(schedule, anchor, now);
      await jobsService.upsertJob({
        ...job,
        scheduleState: {
          ...job.scheduleState,
          ...(nextRunAt ? { nextRunAt } : {}),
          lastTriggeredAt: triggeredAt,
          ...scheduleStatePatch,
        },
        updatedAt: new Date().toISOString(),
      });
      return;
    }
    if (schedule.atTime) {
      await jobsService.upsertJob({
        ...job,
        schedule: { ...schedule, enabled: false },
        scheduleState: {
          ...job.scheduleState,
          nextRunAt: undefined,
          lastTriggeredAt: triggeredAt,
          ...scheduleStatePatch,
        },
        updatedAt: new Date().toISOString(),
      });
      return;
    }
    if (schedule.cron) {
      // Use the scheduled due time as anchor for cron
      const anchor = new Date(scheduledDueAt);
      let nextRunAt = computeNextRunAtAfterSlot(schedule, anchor, now);
      if (!nextRunAt) {
        nextRunAt = computeInitialNextRunAt(schedule, anchor, job.scheduleState);
      }
      await jobsService.upsertJob({
        ...job,
        scheduleState: {
          ...job.scheduleState,
          ...(nextRunAt ? { nextRunAt } : {}),
          lastTriggeredAt: triggeredAt,
          ...scheduleStatePatch,
        },
        updatedAt: new Date().toISOString(),
      });
    }
  }

  private queueWake(
    jobs: JobRecord[],
    cloudSchedulerAuthoritative: boolean,
  ): void {
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    const nowMs = Date.now();
    const ms = msUntilSoonestNextRun(
      jobs,
      nowMs,
      this.runningLeases,
      (job) => isJobDeferredToCloudScheduler(job, cloudSchedulerAuthoritative),
      (job) => this.earliestLeaseAttemptAt(job.id),
    );
    if (ms === null) {
      return;
    }
    // setTimeout overflows above 2^31-1 ms (~24.8 days) and fires after 1ms,
    // which turned far-future schedules (yearly cron, distant one-shots) into
    // a 1ms tick loop. Cap the wake; the next tick re-arms it.
    const delay = Math.min(
      ms === 0
        ? JobsScheduler.WAKE_MIN_MS
        : Math.max(ms, JobsScheduler.WAKE_MIN_MS),
      JobsScheduler.WAKE_MAX_MS,
    );
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.trackedTick();
    }, delay);
  }

  private async tick(): Promise<void> {
    const timer = new PhaseTimer();
    const { waitForWorkspaceReady } = await import("./workspaceReadiness.js");
    await waitForWorkspaceReady();
    timer.mark("workspaceReady");
    if (this.stopped) {
      return;
    }

    const jobsService = getJobsService();
    await jobsService.initialize();
    timer.mark("jobsInitialize");

    console.log(`[JobsScheduler] Tick started at ${new Date().toISOString()}`);
    await jobsService.reconcileStaleRunningJobs();
    timer.mark("reconcileStale");
    void jobsService.maybePruneStaleJobEntries().catch((err) => {
      console.warn(
        "[JobsScheduler] Stale job prune failed:",
        (err as Error).message.slice(0, 120),
      );
    });

    const registrySize = (await jobsService.listJobs()).length;
    timer.mark("listJobs");

    const now = new Date();
    const dueJobIds = jobsService.getDueScheduledJobIds(now);
    const scheduledEnabled = jobsService.getScheduleIndexScheduledCount();
    console.log(
      `[JobsScheduler] Registry ${registrySize} job(s), ${scheduledEnabled} scheduled-enabled, ${dueJobIds.length} due now`,
    );

    const launches: Array<Promise<void>> = [];
    const launchedCount = { value: 0 };
    let enabledCount = scheduledEnabled;
    let dueCount = dueJobIds.length;
    let skippedRunning = 0;
    let skippedCloudPreferred = 0;
    let skippedRunLease = 0;
    let skippedLeaseBackoff = 0;
    const cloudSchedulerAuthoritative = await isCloudSchedulerAuthoritative();
    timer.mark("cloudSchedulerAuth");

    // Installed from the cloud and not turned on here yet (jobs/heldJobs.ts).
    const { readHeldJobIds } = await import("./jobs/heldJobs.js");
    const { getPaprRoot } = await import("../../core/utils/paprRoot.js");
    const heldJobIds = await readHeldJobIds(getPaprRoot()).catch(() => new Set<string>());

    const scanStarted = performance.now();
    for (const jobId of dueJobIds) {
      const job = await jobsService.getJob(jobId);
      if (!job?.schedule?.enabled) {
        continue;
      }
      if (heldJobIds.has(jobId)) {
        continue;
      }

      if (!shouldDesktopSchedulerRunJob(job, cloudSchedulerAuthoritative)) {
        skippedCloudPreferred++;
        continue;
      }

      if (job.status === "running" || job.status === "waiting_permission") {
        //console.log(`[JobsScheduler] Skipping job ${job.id} (${job.name}) - status: ${job.status}`);
        skippedRunning++;
        continue;
      }
      
      const dueAt = job.scheduleState?.nextRunAt;
      if (!dueAt) {
        //console.log(`[JobsScheduler] Skipping job ${job.id} (${job.name}) - no nextRunAt`);
        continue;
      }
      const leaseKey = this.getLeaseKey(job.id);
      if (this.runningLeases.has(leaseKey)) {
        continue;
      }
      // Waiting out a lease call that got no answer. Without this the job stays
      // due, the wake timer re-arms at its 250ms floor, and the desktop asks the
      // memory server about the same slot several times a second.
      const attemptNowMs = Date.now();
      if (this.leasePausedUntil > attemptNowMs) {
        skippedLeaseBackoff++;
        continue;
      }
      const backoff = this.leaseBackoff.get(job.id);
      if (backoff && backoff.dueAt === dueAt && backoff.until > attemptNowMs) {
        skippedLeaseBackoff++;
        continue;
      }
      // Reserve before the network await. tick() runs concurrently (backup poll,
      // wake timer, requestReschedule — and several pile up behind
      // waitForWorkspaceReady after sleep). Checking has() before the await and
      // add() after it let two ticks both launch the same slot; the memory-side
      // lease cannot stop that because it is re-entrant for holder "desktop".
      this.runningLeases.add(leaseKey);

      const runLease = await tryAcquireSchedulerRunLease(job.id, dueAt);
      // When the cloud scheduler is not in charge (logged out, cloud sync off,
      // offline), nothing else can run this slot, so a lease service that
      // cannot answer must not stop the desktop from running the job.
      if (!runLease.acquired && runLease.unavailable && !cloudSchedulerAuthoritative) {
        console.warn(
          `[JobsScheduler] Run lease unavailable for ${job.id}; running locally (cloud scheduler not authoritative)`,
        );
      } else if (!runLease.acquired) {
        this.runningLeases.delete(leaseKey);
        skippedRunLease++;
        if (runLease.unavailable) {
          // No answer: we don't know who has the slot, so keep it due but wait
          // before asking again (and honour Retry-After on a 429).
          this.backOffLease(job.id, dueAt, runLease.retryAfterMs);
        } else {
          // A definite "no": another runner (the cloud scheduler, or this
          // account's other desktop) holds this slot and runs it. The slot is
          // handled, so move to the next one instead of asking again forever.
          this.leaseBackoff.delete(job.id);
          await this.skipSlotHeldElsewhere(job.id, dueAt);
        }
        continue;
      }
      this.leaseBackoff.delete(job.id);

      launchedCount.value += 1;
      const launch = (async () => {
        const triggeredAt = new Date().toISOString();
        try {
          await jobsService.runJobFromScheduler(job.id, dueAt);
          const latest = await jobsService.getJob(job.id);
          if (latest?.schedule?.enabled && latest.schedule) {
            // Getting this far means the job passed validation and launched,
            // which is the signal that clears any permanent-failure streak.
            await this.patchNextRun(
              latest,
              latest.schedule,
              dueAt,
              triggeredAt,
              clearPermanentFailureStreak(),
            );
          }
          const sched = job.schedule as JobSchedule;
          const scheduleType = sched.cron
            ? "cron"
            : sched.intervalMs
              ? "interval"
              : sched.atTime
                ? "atTime"
                : "unknown";
          getGatewayTelemetry().trackFireAndForget(
            "paprwork_scheduler_job_triggered",
            {
              job_id: job.id,
              schedule_type: scheduleType,
            },
          );
        } catch (error) {
          if (error instanceof JobsService.DependencyRunningError) {
            console.log(
              `[JobsScheduler] Skipping ${job.id}: dependency ${error.dependencyId} is still running, will retry next tick`,
            );
          } else {
            console.error(
              `[JobsScheduler] Scheduled run failed for ${job.id}:`,
              error,
            );
            const err =
              error instanceof Error ? error : new Error(String(error));
            // A failed run still consumed its scheduled slot, so nextRunAt must
            // move forward. Leaving it in the past keeps the job permanently due
            // and relaunches it on every tick (several times per second) until
            // someone notices — one job produced 645k failure events in a single
            // week that way. DependencyRunningError is the only legitimate
            // retry-next-tick case and is handled in the branch above; every
            // other error advances the schedule and waits for the next slot.
            // Shared with the park policy rather than re-tested here: the
            // remediation this logs and the decision to stop scheduling have
            // to be about the same set of errors.
            const isUnusableDatabase = isUnusableDatabaseError(error);
            if (isUnusableDatabase) {
              console.error(
                `[JobsScheduler] Job ${job.id} is linked to an unusable database — ` +
                  `re-link or recreate the database.`,
              );
            }
            let scheduleAdvanced = false;
            let parked = false;
            try {
              const latest = await jobsService.getJob(job.id);
              if (latest?.schedule?.enabled && latest.schedule) {
                const outcome = resolveScheduleFailureOutcome(
                  latest.scheduleState,
                  err,
                );
                if (outcome.kind === "park") {
                  // Advancing the slot stops the tick-rate loop but still
                  // burns a run, logs a stack trace, and reports a failure
                  // every interval indefinitely. Once the same
                  // retry-cannot-help error has come back this many times,
                  // scheduling is the thing that is wrong — so stop it and
                  // leave the reason on the record instead of repeating it
                  // forever.
                  await jobsService.upsertJob(
                    buildParkedJobPatch(
                      { ...latest, schedule: latest.schedule },
                      outcome,
                      triggeredAt,
                      new Date().toISOString(),
                    ),
                  );
                  parked = true;
                  console.error(
                    `[JobsScheduler] Paused schedule for ${job.id} (${job.name}): ` +
                      outcome.reason,
                  );
                } else {
                  await this.patchNextRun(
                    latest,
                    latest.schedule,
                    dueAt,
                    triggeredAt,
                    {
                      consecutivePermanentFailures:
                        outcome.consecutivePermanentFailures || undefined,
                    },
                  );
                  scheduleAdvanced = true;
                }
              }
            } catch (patchError) {
              // Never let bookkeeping failure mask the original run failure.
              console.error(
                `[JobsScheduler] Failed to advance next run for ${job.id}:`,
                patchError,
              );
            }
            getGatewayTelemetry().trackFireAndForget(
              "paprwork_scheduler_job_failed",
              {
                job_id: job.id,
                error_type: err.constructor.name,
                schedule_advanced: scheduleAdvanced,
                schedule_parked: parked,
                unusable_database: isUnusableDatabase,
              },
            );
          }
        } finally {
          this.runningLeases.delete(leaseKey);
          if (runLease.runId) {
            await releaseSchedulerRunLease(job.id, dueAt, runLease.runId);
          }
        }
      })();
      launches.push(launch);
    }
    timer.mark(`scanDue(${Math.round(performance.now() - scanStarted)}ms)`);

    await Promise.all(launches);
    timer.mark(`launches(${launchedCount.value})`);

    const wakeJobs = jobsService.getScheduledJobsForWake();
    timer.mark("listJobsAfter");
    this.queueWake(wakeJobs, cloudSchedulerAuthoritative);
    timer.mark("queueWake");

    const elapsed = timer.totalMs();
    console.log(
      `[JobsScheduler] Tick completed in ${elapsed}ms - ` +
        `enabled: ${enabledCount}, due: ${dueCount}, launched: ${launchedCount.value}, ` +
        `skipped: ${skippedRunning}, cloud_deferred: ${skippedCloudPreferred}, lease_contention: ${skippedRunLease}, lease_backoff: ${skippedLeaseBackoff}`,
    );
    if (elapsed >= 100) {
      timer.log("JobsScheduler phases");
    }
  }
}

export function getJobsScheduler(): JobsScheduler {
  if (!jobsSchedulerInstance) {
    jobsSchedulerInstance = new JobsScheduler();
  }
  return jobsSchedulerInstance;
}

export function startJobsScheduler(): void {
  const scheduler = getJobsScheduler();
  scheduler.start();
}

/** Tests: stop timers, wait for any tick already running, and drop the singleton so a tick can't outlive the test's temp workspace. */
export async function resetJobsSchedulerForTests(): Promise<void> {
  const scheduler = jobsSchedulerInstance;
  jobsSchedulerInstance = null;
  if (!scheduler) {
    return;
  }
  scheduler.stop();
  await scheduler.drain();
}
