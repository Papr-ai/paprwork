import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  declineCloudApp,
  planCloudArrivals,
  readCloudArrivalsState,
  undeclineCloudApp,
  writeCloudArrivalsState,
} from "./cloudArrivals.js";

const me = "user-1";
const ns = "ns-1";
const app = (appId: string, over: Record<string, unknown> = {}) => ({
  appId,
  namespaceId: ns,
  publisherUserId: me,
  name: appId,
  ...over,
});
const base = {
  userId: me,
  namespaceId: ns,
  catalog: [] as ReturnType<typeof app>[],
  localAppIds: new Set<string>(),
  cloudJobs: [] as { id: string; appIds: string[] }[],
  localJobIds: new Set<string>(),
  deletedJobIds: new Set<string>(),
  state: { baselineAt: "2026-12-01T00:00:00Z", declinedAppIds: [] as string[] },
};

describe("planCloudArrivals", () => {
  it("brings down own apps in this workspace that are missing here", () => {
    const plan = planCloudArrivals({
      ...base,
      catalog: [
        app("new"),
        app("here"),
        app("someone-else", { publisherUserId: "user-2" }),
        app("other-ws", { namespaceId: "ns-2" }),
        app("no-ws", { namespaceId: undefined }),
        app("deleted-here"),
      ],
      localAppIds: new Set(["here"]),
      state: { ...base.state, declinedAppIds: ["deleted-here"] },
    });
    expect(plan.pullApps.map((a) => a.appId)).toEqual(["new"]);
    expect(plan.baselineMissing).toEqual([]);
  });

  it("only records what is missing on the first check", () => {
    const plan = planCloudArrivals({
      ...base,
      catalog: [app("old")],
      state: { declinedAppIds: [] },
    });
    expect(plan.pullApps).toEqual([]);
    expect(plan.baselineMissing.map((a) => a.appId)).toEqual(["old"]);
  });

  it("refreshes local apps whose cloud jobs are not registered here", () => {
    const plan = planCloudArrivals({
      ...base,
      localAppIds: new Set(["a1", "a2"]),
      cloudJobs: [
        { id: "j-new", appIds: ["a1"] },
        { id: "j-here", appIds: ["a2"] },
        { id: "j-deleted", appIds: ["a2"] },
        { id: "j-elsewhere", appIds: ["a3"] },
      ],
      localJobIds: new Set(["j-here"]),
      deletedJobIds: new Set(["j-deleted"]),
    });
    expect(plan.refreshAppIds).toEqual(["a1"]);
  });
});

describe("cloud arrivals state", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-arrivals-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("declines and undeclines apps", async () => {
    expect(await readCloudArrivalsState(dir)).toEqual({ declinedAppIds: [] });
    await writeCloudArrivalsState(dir, { baselineAt: "t", declinedAppIds: [] });
    await declineCloudApp(dir, "a1");
    await declineCloudApp(dir, "a1");
    expect(await readCloudArrivalsState(dir)).toEqual({
      baselineAt: "t",
      declinedAppIds: ["a1"],
    });
    await undeclineCloudApp(dir, "a1");
    expect((await readCloudArrivalsState(dir)).declinedAppIds).toEqual([]);
  });
});
