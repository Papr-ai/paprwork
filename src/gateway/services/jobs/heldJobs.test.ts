import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { holdJobs, isJobHeld, readHeldJobIds, releaseHeldJob, resetHeldJobsCacheForTests } from "./heldJobs.js";

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "held-jobs-"));
  resetHeldJobsCacheForTests();
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("held jobs", () => {
  it("holds jobs installed from the cloud until turned on, and survives a restart", async () => {
    expect(await isJobHeld(dir, "j1")).toBe(false);
    await holdJobs(dir, ["j1", "j2"]);
    resetHeldJobsCacheForTests();
    expect([...(await readHeldJobIds(dir))].sort()).toEqual(["j1", "j2"]);
    expect(await releaseHeldJob(dir, "j1")).toBe(true);
    expect(await releaseHeldJob(dir, "j1")).toBe(false);
    resetHeldJobsCacheForTests();
    expect([...(await readHeldJobIds(dir))]).toEqual(["j2"]);
  });
});
