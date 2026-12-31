import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adoptableJobIds, adoptedJobRealPath } from "./adoptPulledJobs.js";

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "adopt-jobs-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const job = (id: string, appIds: string[]) => JSON.stringify({ id, name: "J", type: "python", appIds });

const asked = { userAsked: true };

describe("adoptableJobIds", () => {
  it("never adopts a job on an automatic pull", async () => {
    const upstream = new Map([["jobs/j1/job.json", job("j1", ["app1"])]]);
    expect([...(await adoptableJobIds(dir, "app1", upstream))]).toEqual([]);
    expect([...(await adoptableJobIds(dir, "app1", upstream, { userAsked: false }))]).toEqual([]);
  });

  it("takes a cloud-made job of this app whose folder is free here", async () => {
    const upstream = new Map([
      ["jobs/j1/job.json", job("j1", ["app1"])],
      ["jobs/j1/main.py", "print(1)"],
      ["index.html", "<p/>"],
    ]);
    const ids = await adoptableJobIds(dir, "app1", upstream, asked);
    expect([...ids]).toEqual(["j1"]);
    expect(adoptedJobRealPath(dir, "jobs/j1/main.py", ids)).toBe(path.join(dir, "Jobs", "j1", "main.py"));
    expect(adoptedJobRealPath(dir, "jobs/j1/../x", ids)).toBeNull();
  });

  it("skips other apps' jobs, mismatched ids, taken folders, deleted jobs and bad json", async () => {
    await fs.mkdir(path.join(dir, "Jobs", "taken"), { recursive: true });
    await fs.writeFile(path.join(dir, "job-tombstones.json"), JSON.stringify({ ids: ["gone"] })).catch(() => {});
    const upstream = new Map([
      ["jobs/other/job.json", job("other", ["app2"])],
      ["jobs/liar/job.json", job("someone-else", ["app1"])],
      ["jobs/taken/job.json", job("taken", ["app1"])],
      ["jobs/bad/job.json", "{"],
      ["jobs/nodef/main.py", "x"],
    ]);
    expect([...(await adoptableJobIds(dir, "app1", upstream, asked))]).toEqual([]);
  });
});
