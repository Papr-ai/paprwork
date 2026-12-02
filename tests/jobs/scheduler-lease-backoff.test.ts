/**
 * Regression: a desktop whose lease call was refused or rate-limited left the
 * job due, so the wake timer re-armed at its 250ms floor and asked the memory
 * server about the same slot several times a second — one desktop sent 15k+
 * lease calls a day, nearly all 429s.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { getJobsService } from "../../src/gateway/services/JobsService.js";
import { JobsScheduler } from "../../src/gateway/services/JobsScheduler.js";
import type { JobRecord } from "../../src/gateway/services/JobsService.js";
import * as cloudSchedulerAuthority from "../../src/gateway/utils/cloudSchedulerAuthority.js";
import * as jobSchedulerRunLease from "../../src/gateway/services/jobs/jobSchedulerRunLease.js";
import { parseRetryAfterMs } from "../../src/gateway/services/jobs/jobSchedulerRunLease.js";
import { isScheduleDue } from "../../src/gateway/services/jobs/scheduleEngine.js";

function dueJob(id: string): JobRecord {
  const now = Date.now();
  return {
    id,
    name: id,
    type: "shell",
    status: "pending",
    appIds: ["__standalone__"],
    command: "echo hi",
    executionCapability: "local-preferred",
    schedule: { enabled: true, intervalMs: 60_000 },
    scheduleState: { nextRunAt: new Date(now - 1000).toISOString() },
    createdAt: new Date(now - 5000).toISOString(),
    updatedAt: new Date(now - 5000).toISOString(),
  };
}

function setup(job: JobRecord) {
  vi.spyOn(cloudSchedulerAuthority, "isCloudSchedulerAuthoritative").mockResolvedValue(true);
  const jobsService = getJobsService();
  vi.spyOn(jobsService, "initialize").mockResolvedValue(undefined);
  vi.spyOn(jobsService, "reconcileStaleRunningJobs").mockResolvedValue(undefined as never);
  vi.spyOn(jobsService, "listJobs").mockResolvedValue([job]);
  vi.spyOn(jobsService, "getDueScheduledJobIds").mockImplementation((now: Date) =>
    isScheduleDue(job.schedule, job.scheduleState, now) ? [job.id] : [],
  );
  vi.spyOn(jobsService, "getScheduleIndexScheduledCount").mockReturnValue(1);
  vi.spyOn(jobsService, "getScheduledJobsForWake").mockReturnValue([job]);
  vi.spyOn(jobsService, "getJob").mockResolvedValue(job);
  const runSpy = vi.spyOn(jobsService, "runJobFromScheduler").mockResolvedValue(undefined as never);
  const upsertSpy = vi.spyOn(jobsService, "upsertJob").mockResolvedValue(job);
  return { runSpy, upsertSpy };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("JobsScheduler lease backoff", () => {
  test("after a 429 it does not ask again on the next tick", async () => {
    const job = dueJob("job-429");
    const { runSpy } = setup(job);
    const acquire = vi
      .spyOn(jobSchedulerRunLease, "tryAcquireSchedulerRunLease")
      .mockResolvedValue({ acquired: false, unavailable: true, retryAfterMs: 60_000 });
    const scheduler = new JobsScheduler();

    await scheduler.tickNow();
    await scheduler.tickNow();
    await scheduler.tickNow();

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(runSpy).not.toHaveBeenCalled();
    scheduler.stop();
  });

  test("after a 5xx it backs off this slot instead of retrying every tick", async () => {
    const job = dueJob("job-5xx");
    setup(job);
    const acquire = vi
      .spyOn(jobSchedulerRunLease, "tryAcquireSchedulerRunLease")
      .mockResolvedValue({ acquired: false, unavailable: true });
    const scheduler = new JobsScheduler();

    await scheduler.tickNow();
    await scheduler.tickNow();

    expect(acquire).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  test("a slot another runner holds is skipped, not asked about again", async () => {
    const job = dueJob("job-held");
    const { runSpy, upsertSpy } = setup(job);
    vi.spyOn(jobSchedulerRunLease, "tryAcquireSchedulerRunLease").mockResolvedValue({
      acquired: false,
    });
    const scheduler = new JobsScheduler();

    await scheduler.tickNow();

    expect(runSpy).not.toHaveBeenCalled();
    expect(upsertSpy).toHaveBeenCalledOnce();
    const patched = upsertSpy.mock.calls[0]?.[0] as JobRecord;
    expect(new Date(String(patched.scheduleState?.nextRunAt)).getTime()).toBeGreaterThan(Date.now());
    // Not run here, so it must not look like this desktop triggered it.
    expect(patched.scheduleState?.lastTriggeredAt).toBe(job.scheduleState?.lastTriggeredAt);
    scheduler.stop();
  });

  test("an acquired lease still runs the job", async () => {
    const job = dueJob("job-ok");
    const { runSpy } = setup(job);
    vi.spyOn(jobSchedulerRunLease, "tryAcquireSchedulerRunLease").mockResolvedValue({
      acquired: true,
      runId: "r1",
    });
    vi.spyOn(jobSchedulerRunLease, "releaseSchedulerRunLease").mockResolvedValue(undefined);
    const scheduler = new JobsScheduler();

    await scheduler.tickNow();

    expect(runSpy).toHaveBeenCalledOnce();
    scheduler.stop();
  });
});

describe("parseRetryAfterMs", () => {
  test("seconds and HTTP dates, clamped", () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    expect(parseRetryAfterMs("30", now)).toBe(30_000);
    expect(parseRetryAfterMs("0", now)).toBe(1_000);
    expect(parseRetryAfterMs("99999", now)).toBe(15 * 60_000);
    expect(parseRetryAfterMs("Tue, 01 Dec 2026 00:01:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfterMs("soon", now)).toBeUndefined();
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
  });
});
