/**
 * A team copy's jobs are the ones its app ships in jobs/, not only those the
 * local job list happens to link. Scout (2026-12-17): 6 of 9 shipped jobs had
 * deleted marks nobody set on purpose, dropped out of the job list on every
 * reload, and Get updates skipped them, so they kept running October code.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppDependentJobIds } from "../../../src/gateway/services/cloudSync/resolveAppDependentJobs.js";
import {
  addJobTombstones,
  clearJobTombstones,
  liftStaleShippedJobTombstones,
  readDeliberateJobTombstones,
  readJobTombstones,
  shippedJobIdsInFiles,
} from "../../../src/gateway/services/jobs/jobTombstones.js";

const APP = "644d7cee-fab2-43c3-a68d-182d8113ddba";
const STREAM = "5e4be895-0323-4977-bbc7-e456c4131d60";
const SIGNALS = "05ab2f43-ce54-4ec9-8ee9-e0069549c643";
const PEOPLE = "6e4572d2-0930-4d14-8f36-9491a5765fa2";
const OTHER_APP_JOB = "6a31a16d-9b88-48fe-b4f7-0b25567729be";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function write(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

/** Scout-shaped workspace: job list links only scout_stream; the app ships three. */
function scoutWorkspace(opts: { mode?: "track" | "fork" | null } = {}): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "team-copy-jobs-"));
  dirs.push(home);
  const app = path.join(home, "apps", APP);
  write(path.join(app, "data-sources.json"), { sources: [{ alias: "scout", dbId: "db-1" }] });
  if (opts.mode !== null) {
    write(path.join(app, "papr-cloud-lineage.json"), { mode: opts.mode ?? "track", source: { appId: "publisher" } });
  }
  for (const id of [STREAM, SIGNALS, PEOPLE]) {
    write(path.join(app, "jobs", id, "job.json"), { id, name: id.slice(0, 8), appIds: [APP] });
    write(path.join(home, "Jobs", id, "job.json"), { id, name: id.slice(0, 8), appIds: [APP] });
  }
  // A folder whose job.json names another app, or another id, is not shipped by this app.
  write(path.join(app, "jobs", OTHER_APP_JOB, "job.json"), { id: OTHER_APP_JOB, appIds: ["someone-else"] });
  write(path.join(app, "jobs", "not-a-uuid", "job.json"), { id: "not-a-uuid", appIds: [APP] });
  write(path.join(home, "data", "jobs.json"), { jobs: [{ id: STREAM, appIds: [APP] }] });
  return home;
}

describe("team copy owns the jobs its app ships", () => {
  it("counts shipped jobs missing from the job list", () => {
    const home = scoutWorkspace();
    expect(resolveAppDependentJobIds(home, APP)).toEqual([SIGNALS, STREAM, PEOPLE].sort());
  });

  it("leaves out a shipped job deleted on this computer", async () => {
    const home = scoutWorkspace();
    await addJobTombstones(home, [PEOPLE], { deliberate: true });
    expect(resolveAppDependentJobIds(home, APP)).toEqual([SIGNALS, STREAM].sort());
  });

  it("an app this person owns still goes by its job list (no lineage)", () => {
    const home = scoutWorkspace({ mode: null });
    expect(resolveAppDependentJobIds(home, APP)).toEqual([STREAM]);
  });

  it("a fork goes by its job list too", () => {
    const home = scoutWorkspace({ mode: "fork" });
    expect(resolveAppDependentJobIds(home, APP)).toEqual([STREAM]);
  });

  it("a publisher checkout (sourceAppId) counts the jobs the app ships", () => {
    const home = scoutWorkspace({ mode: null });
    expect(resolveAppDependentJobIds(home, APP, { sourceAppId: APP })).toEqual([SIGNALS, STREAM, PEOPLE].sort());
  });

  it("sees a job added to jobs/ after the first lookup", () => {
    const home = scoutWorkspace();
    expect(resolveAppDependentJobIds(home, APP)).not.toContain(OTHER_APP_JOB);
    write(path.join(home, "apps", APP, "jobs", OTHER_APP_JOB, "job.json"), { id: OTHER_APP_JOB, appIds: [APP, "x"] });
    expect(resolveAppDependentJobIds(home, APP)).toContain(OTHER_APP_JOB);
  });
});

describe("deleted marks: on purpose vs left behind", () => {
  it("a mark nobody set on purpose is lifted when the job is still on disk", async () => {
    const home = scoutWorkspace();
    await addJobTombstones(home, [SIGNALS, PEOPLE]); // older build / synced / app delete
    const lifted = await liftStaleShippedJobTombstones(home, [STREAM, SIGNALS, PEOPLE]);
    expect(lifted.sort()).toEqual([SIGNALS, PEOPLE].sort());
    expect((await readJobTombstones(home)).size).toBe(0);
  });

  it("a job deleted on purpose stays deleted", async () => {
    const home = scoutWorkspace();
    await addJobTombstones(home, [SIGNALS], { deliberate: true });
    expect(await liftStaleShippedJobTombstones(home, [SIGNALS])).toEqual([]);
    expect((await readJobTombstones(home)).has(SIGNALS)).toBe(true);
    expect((await readDeliberateJobTombstones(home)).has(SIGNALS)).toBe(true);
  });

  it("a mark whose job folder is gone stays (a real delete before marks were recorded)", async () => {
    const home = scoutWorkspace();
    fs.rmSync(path.join(home, "Jobs", PEOPLE), { recursive: true });
    await addJobTombstones(home, [PEOPLE]);
    expect(await liftStaleShippedJobTombstones(home, [PEOPLE])).toEqual([]);
    expect((await readJobTombstones(home)).has(PEOPLE)).toBe(true);
  });

  it("only jobs the app ships are touched", async () => {
    const home = scoutWorkspace();
    await addJobTombstones(home, [SIGNALS, OTHER_APP_JOB]);
    write(path.join(home, "Jobs", OTHER_APP_JOB, "job.json"), { id: OTHER_APP_JOB, appIds: ["someone-else"] });
    expect(await liftStaleShippedJobTombstones(home, [SIGNALS])).toEqual([SIGNALS]);
    expect((await readJobTombstones(home)).has(OTHER_APP_JOB)).toBe(true);
  });

  it("clearing a mark (reinstall) also forgets it was deliberate", async () => {
    const home = scoutWorkspace();
    await addJobTombstones(home, [SIGNALS], { deliberate: true });
    await clearJobTombstones(home, [SIGNALS]);
    await addJobTombstones(home, [SIGNALS]);
    expect((await readDeliberateJobTombstones(home)).has(SIGNALS)).toBe(false);
  });

  it("an existing marks file without deliberateJobIds still reads", async () => {
    const home = scoutWorkspace();
    write(path.join(home, "data", ".job-tombstones.json"), { removedJobIds: [SIGNALS], updatedAt: "2026-12-12T00:00:00.000Z" });
    expect((await readJobTombstones(home)).has(SIGNALS)).toBe(true);
    expect((await readDeliberateJobTombstones(home)).size).toBe(0);
  });
});

describe("shippedJobIdsInFiles", () => {
  it("reads job ids from the web copy's jobs/{id}/job.json for this app only", () => {
    const files = new Map<string, string>([
      [`jobs/${SIGNALS}/job.json`, JSON.stringify({ id: SIGNALS, appIds: [APP] })],
      [`jobs/${SIGNALS}/code/run.py`, "print(1)"],
      [`jobs/${OTHER_APP_JOB}/job.json`, JSON.stringify({ id: OTHER_APP_JOB, appIds: ["x"] })],
      [`jobs/${PEOPLE}/job.json`, JSON.stringify({ id: STREAM, appIds: [APP] })],
      [`jobs/${STREAM}/job.json`, "{not json"],
      ["app.ts", "export {}"],
    ]);
    expect(shippedJobIdsInFiles(files, APP)).toEqual([SIGNALS]);
  });
});
