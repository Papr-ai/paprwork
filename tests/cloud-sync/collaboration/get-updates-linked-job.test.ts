/**
 * Get updates for a linked job writes Jobs/{id}/ (where the job runs and what
 * publish sends), not only the app folder copy. Before, the copy updated and
 * the job kept running its old code, and the next publish sent that old code
 * back to the web.
 */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const APP_ID = "22222222-3333-4444-5555-666666666666";
const buildApp = vi.fn(async () => ({ success: true }));
const state = { remoteFiles: {} as Record<string, string>, commitSha: "sha-1", published: [] as string[] };

vi.mock("../../../src/gateway/services/syncV3/AppOpsClient.js", async () => {
  const { computeBlobOidForContent } = await import("../../../src/gateway/services/syncV3/computeParentHash.js");
  return {
    fetchAppRepoHead: vi.fn(async () => ({
      commitSha: state.commitSha,
      files: await Promise.all(
        Object.entries(state.remoteFiles).map(async ([p, c]) => ({ path: p, blobOid: await computeBlobOidForContent(c) })),
      ),
    })),
  };
});
vi.mock("../../../src/gateway/services/syncV3/AppRepoClient.js", () => ({
  getAppRepoRecord: vi.fn(async () => ({ cloneUrl: "x", appId: APP_ID })),
  ensureAppRepoRecord: vi.fn(async () => ({ cloneUrl: "x", appId: APP_ID })),
  fetchAppRepoReadCredentials: vi.fn(async () => ({ token: "t", cloneUrl: "x", repoPath: "" })),
}));
vi.mock("../../../src/gateway/services/cloudSync/cloudGitClone.js", () => ({
  isGitRepositoryNotFoundError: () => false,
  cloneCloudAppSource: vi.fn(async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "remote-"));
    execFileSync("git", ["init", "-q", dir]);
    // Every version ever published is in the object store, like the real repo.
    for (const content of state.published) {
      execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: content });
    }
    for (const [rel, content] of Object.entries(state.remoteFiles)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), content);
    }
    return { sourceDir: dir, repoDir: dir, cleanup: async () => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
  }),
}));
vi.mock("../../../src/gateway/services/cloudSync/pendingLocalUploads.js", () => ({ appNeedsOrderedFlushAsync: vi.fn(async () => false) }));
vi.mock("../../../src/gateway/services/cloudSync/cloudSyncSingleton.js", () => ({
  getCloudSyncService: () => ({ ensureFreshToken: async () => "tok", markRelativePathSynced: () => {}, clearManualFlushError: () => {} }),
}));
vi.mock("../../../src/gateway/services/AppService.js", async () => {
  const { getPaprAppsRoot } = await import("../../../src/core/utils/paprRoot.js");
  return {
    getAppService: () => ({
      getApp: async () => null,
      updateApp: async () => {},
      buildApp,
      writeAppFile: async (appId: string, rel: string, content: string) => {
        const full = path.join(getPaprAppsRoot(), appId, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, content);
        return true;
      },
    }),
  };
});
vi.mock("../../../src/gateway/services/DatabaseRegistryService.js", () => ({
  getDatabaseRegistryService: () => ({ listBySchemaOwnerApp: () => [] }),
  registrySlugFromLocalPath: () => null,
}));
vi.mock("../../../src/gateway/services/jobs/databaseMigrations.js", () => ({ applyRegistryDatabaseMigrations: vi.fn(async () => []) }));
vi.mock("../../../src/gateway/websocket/index.js", () => ({ broadcast: vi.fn() }));
vi.mock("../../../src/gateway/services/TursoSyncBridge.js", () => ({ getTursoSyncBridge: () => null }));
vi.mock("../../../src/gateway/services/tursoSyncSession.js", () => ({ reconcileLinkedSourcesFromCloud: vi.fn() }));
const reloadJobs = vi.fn(async () => {});
vi.mock("../../../src/gateway/services/JobsService.js", () => ({ getJobsService: () => ({ reloadJobs }) }));

import { getPaprAppsRoot, getPaprRoot } from "../../../src/core/utils/paprRoot.js";
import { pullAppCodeFromRepo } from "../../../src/gateway/services/syncV3/pullAppCodeFromRepo.js";

const JOB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const appFile = (rel: string) => path.join(getPaprAppsRoot(), APP_ID, rel);
const jobFile = (rel: string) => path.join(getPaprRoot(), "Jobs", JOB, rel);
const readJob = (rel: string) => fs.readFile(jobFile(rel), "utf8");

function publish(files: Record<string, string>, sha: string): void {
  state.remoteFiles = files;
  state.commitSha = sha;
  state.published.push(...Object.values(files));
}

const jobJson = (over: Record<string, unknown> = {}) =>
  `${JSON.stringify({ id: JOB, name: "Sync", type: "python", appIds: [APP_ID], writeDbIds: ["db-1"], command: "python3 code/run.py", schedule: { enabled: true, cron: "0 7 * * *" }, createdAt: "2026-01-01T00:00:00.000Z", ...over }, null, 2)}\n`;
const DATA_SOURCES = `${JSON.stringify({ sources: [{ alias: "gtm", jobId: JOB }] })}\n`;

beforeEach(async () => {
  process.env.PAPR_HOME = await fs.mkdtemp(path.join(os.tmpdir(), "job-pull-home-"));
  state.published = [];
  reloadJobs.mockClear();
  publish({
    "data-sources.json": DATA_SOURCES,
    [`jobs/${JOB}/job.json`]: jobJson(),
    [`jobs/${JOB}/code/run.py`]: "print('v1')\n",
  }, "sha-1");
  // This computer: the job runs from Jobs/{id}/ and carries its own run state.
  await fs.mkdir(path.join(getPaprAppsRoot(), APP_ID), { recursive: true });
  await fs.writeFile(appFile("data-sources.json"), DATA_SOURCES);
  await fs.mkdir(jobFile("code"), { recursive: true });
  await fs.writeFile(jobFile("job.json"), JSON.stringify({ ...JSON.parse(jobJson()), status: "completed", lastRunAt: "2026-02-01T00:00:00.000Z" }, null, 2));
  await fs.writeFile(jobFile("code/run.py"), "print('v1')\n");
  await pullAppCodeFromRepo(APP_ID, { token: "t", allowRecentSkip: false });
});

describe("Get updates on a linked job", () => {
  it("writes the job where it runs, keeps its run state, reloads jobs", async () => {
    publish({
      ...state.remoteFiles,
      [`jobs/${JOB}/job.json`]: jobJson({ writeDbIds: ["db-2"], schedule: { enabled: true, cron: "0 9 * * *" } }),
      [`jobs/${JOB}/code/run.py`]: "print('v2')\n",
    }, "sha-2");

    const res = await pullAppCodeFromRepo(APP_ID, { token: "t", allowRecentSkip: false });

    expect(res.conflictFiles).toEqual([]);
    expect(await readJob("code/run.py")).toBe("print('v2')\n");
    const job = JSON.parse(await readJob("job.json"));
    expect(job.writeDbIds).toEqual(["db-2"]);
    expect(job.schedule).toEqual({ enabled: true, cron: "0 9 * * *" });
    expect(job.status).toBe("completed");
    expect(job.lastRunAt).toBe("2026-02-01T00:00:00.000Z");
    expect(reloadJobs).toHaveBeenCalled();
  });

  it("a stale app-folder copy is not mistaken for a local edit", async () => {
    // The copy is old; the job itself already matches the web. Nothing to merge.
    await fs.mkdir(path.dirname(appFile(`jobs/${JOB}/code/run.py`)), { recursive: true });
    await fs.writeFile(appFile(`jobs/${JOB}/code/run.py`), "print('ancient')\n");
    publish({ ...state.remoteFiles, "app.ts": "export {};\n" }, "sha-3");

    const res = await pullAppCodeFromRepo(APP_ID, { token: "t", allowRecentSkip: false });

    expect(res.conflictFiles).toEqual([]);
    expect(res.mergedFiles ?? []).toEqual([]);
    expect(await readJob("code/run.py")).toBe("print('v1')\n");
  });

  it("an edit to the running job merges with the web's change like any file", async () => {
    await fs.writeFile(jobFile("code/run.py"), "print('v1')\nprint('mine')\n");
    publish({ ...state.remoteFiles, [`jobs/${JOB}/code/run.py`]: "print('theirs')\nprint('v1')\n" }, "sha-4");

    const res = await pullAppCodeFromRepo(APP_ID, { token: "t", allowRecentSkip: false });

    expect(res.conflictFiles).toEqual([]);
    expect(await readJob("code/run.py")).toBe("print('theirs')\nprint('v1')\nprint('mine')\n");
  });
});

describe("Get updates on a team copy's shipped job missing from the job list (Scout)", () => {
  const SHIPPED = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
  const shippedJson = `${JSON.stringify({ id: SHIPPED, name: "scout_signals", type: "python", appIds: [APP_ID], command: "python3 code/run.py" }, null, 2)}\n`;
  const shippedFile = (rel: string) => path.join(getPaprRoot(), "Jobs", SHIPPED, rel);

  beforeEach(async () => {
    // Team copy, job folder on disk with old code, not linked by data-sources,
    // and a deleted mark nobody set on purpose (older build / earlier copy).
    await fs.writeFile(appFile("papr-cloud-lineage.json"), JSON.stringify({ mode: "track", source: { appId: APP_ID } }));
    await fs.mkdir(shippedFile("code"), { recursive: true });
    await fs.writeFile(shippedFile("job.json"), shippedJson);
    await fs.writeFile(shippedFile("code/run.py"), "print('october')\n");
    await fs.mkdir(path.dirname(appFile(`jobs/${SHIPPED}/job.json`)), { recursive: true });
    await fs.writeFile(appFile(`jobs/${SHIPPED}/job.json`), shippedJson);
    await fs.mkdir(path.join(getPaprRoot(), "data"), { recursive: true });
    await fs.writeFile(
      path.join(getPaprRoot(), "data", ".job-tombstones.json"),
      JSON.stringify({ removedJobIds: [SHIPPED], updatedAt: "2026-12-12T00:00:00.000Z" }),
    );
    // October: the web had the same code this computer still runs.
    publish({
      ...state.remoteFiles,
      [`jobs/${SHIPPED}/job.json`]: shippedJson,
      [`jobs/${SHIPPED}/code/run.py`]: "print('october')\n",
    }, "sha-oct");
    await pullAppCodeFromRepo(APP_ID, { token: "t", allowRecentSkip: false });
    await fs.writeFile(
      path.join(getPaprRoot(), "data", ".job-tombstones.json"),
      JSON.stringify({ removedJobIds: [SHIPPED], updatedAt: "2026-12-12T00:00:00.000Z" }),
    );
  });

  it("lifts the stale mark and writes the new code where the job runs", async () => {
    publish({
      ...state.remoteFiles,
      [`jobs/${SHIPPED}/job.json`]: shippedJson,
      [`jobs/${SHIPPED}/code/run.py`]: "print('december')\n",
    }, "sha-5");

    const res = await pullAppCodeFromRepo(APP_ID, { token: "t", allowRecentSkip: false });

    expect(res.conflictFiles).toEqual([]);
    expect(await fs.readFile(shippedFile("code/run.py"), "utf8")).toBe("print('december')\n");
    const marks = JSON.parse(await fs.readFile(path.join(getPaprRoot(), "data", ".job-tombstones.json"), "utf8"));
    expect(marks.removedJobIds).not.toContain(SHIPPED);
    expect(reloadJobs).toHaveBeenCalled();
  });

  it("a job deleted on purpose stays deleted and its code is not written", async () => {
    await fs.writeFile(
      path.join(getPaprRoot(), "data", ".job-tombstones.json"),
      JSON.stringify({ removedJobIds: [SHIPPED], deliberateJobIds: [SHIPPED], updatedAt: "2026-12-12T00:00:00.000Z" }),
    );
    publish({
      ...state.remoteFiles,
      [`jobs/${SHIPPED}/job.json`]: shippedJson,
      [`jobs/${SHIPPED}/code/run.py`]: "print('december')\n",
    }, "sha-6");

    await pullAppCodeFromRepo(APP_ID, { token: "t", allowRecentSkip: false });

    expect(await fs.readFile(shippedFile("code/run.py"), "utf8")).toBe("print('october')\n");
    const marks = JSON.parse(await fs.readFile(path.join(getPaprRoot(), "data", ".job-tombstones.json"), "utf8"));
    expect(marks.removedJobIds).toContain(SHIPPED);
  });
});
