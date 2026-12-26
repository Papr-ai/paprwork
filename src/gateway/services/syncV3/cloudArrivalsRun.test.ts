import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let home = "";
const catalog = vi.fn();
const cloudJobs = vi.fn();
const adopt = vi.fn();
const pull = vi.fn();
const notices: { key: string; title: string; body?: string }[] = [];
let localApps: { id: string; title: string }[] = [];
let jobs: {
  id: string;
  name: string;
  appIds: string[];
  schedule?: { enabled: boolean };
}[] = [];

vi.mock("../../../core/utils/paprRoot.js", () => ({
  getPaprRoot: () => home,
  isCloudAgentGatewayMode: () => false,
}));
vi.mock("../../../core/utils/appWorkspaceScope.js", () => ({
  readActiveAppWorkspaceScope: () => ({
    organizationId: "org",
    namespaceId: "ns",
  }),
}));
vi.mock("../../utils/paprUserId.js", () => ({ getPaprUserId: () => "me" }));
vi.mock("../cloudAgentGateway/cloudAppCatalog.js", () => ({
  fetchCloudAccessibleApps: () => catalog(),
}));
vi.mock("./MetadataRegistryClient.js", () => ({
  fetchJobsIndexFromCloudDirect: () => cloudJobs(),
}));
vi.mock("../cloudSync/cloudSyncSingleton.js", () => ({
  getCloudSyncService: () => null,
}));
vi.mock("./pullAppFromCloud.js", () => ({
  pullAppFromCloud: async (appId: string, opts: unknown) => {
    pull(appId, opts);
    if (appId === "a-new")
      jobs.push({
        id: "j-new",
        name: "Opener writer",
        appIds: ["a-new"],
        schedule: { enabled: true },
      });
    if (appId === "a-here")
      jobs.push({ id: "j-mcp", name: "Signal watch", appIds: ["a-here"] });
  },
}));
vi.mock("../AppService.js", () => ({
  getAppService: () => ({
    listApps: async () => localApps,
    getApp: async (id: string) => localApps.find((a) => a.id === id) ?? null,
    adoptOwnCloudApp: async (entry: { appId: string; name: string }) => {
      adopt(entry.appId);
      const app = { id: entry.appId, title: entry.name };
      localApps.push(app);
      return app;
    },
  }),
}));
vi.mock("../JobsService.js", () => ({
  getJobsService: () => ({ listJobs: async () => [...jobs] }),
}));
vi.mock("../notifications/NoticeService.js", () => ({
  tryNotify: (n: { key: string; title: string; body?: string }) =>
    notices.push(n),
}));

const { checkCloudArrivals } = await import("./cloudArrivalsRun.js");
const { readCloudArrivalsState, writeCloudArrivalsState } =
  await import("./cloudArrivals.js");

const entry = (appId: string, name: string) => ({
  appId,
  name,
  namespaceId: "ns",
  publisherUserId: "me",
});

describe("checkCloudArrivals", () => {
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-arrivals-run-"));
    localApps = [{ id: "a-here", title: "Here" }];
    jobs = [];
    notices.length = 0;
    [catalog, cloudJobs, adopt, pull].forEach((m) => m.mockReset());
  });
  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
  });

  it("first check records missing apps without bringing them back", async () => {
    catalog.mockResolvedValue([entry("a-old", "Old app")]);
    cloudJobs.mockResolvedValue([]);
    await checkCloudArrivals();
    expect(adopt).not.toHaveBeenCalled();
    const state = await readCloudArrivalsState(home);
    expect(state.baselineAt).toBeTruthy();
    expect(state.declinedAppIds).toEqual(["a-old"]);
    expect(notices.map((n) => n.key)).toEqual(["cloud.arrivals:baseline"]);
  });

  it("brings a new cloud app here with its jobs, and adopts a cloud job of a local app", async () => {
    await writeCloudArrivalsState(home, {
      baselineAt: "t",
      declinedAppIds: [],
    });
    catalog.mockResolvedValue([
      entry("a-here", "Here"),
      entry("a-new", "Signal Desk"),
    ]);
    cloudJobs.mockResolvedValue([
      { id: "j-new", appIds: ["a-new"], origin: "mcp" },
      { id: "j-mcp", appIds: ["a-here"], origin: "mcp" },
    ]);
    await checkCloudArrivals();
    expect(adopt).toHaveBeenCalledWith("a-new");
    expect(pull.mock.calls.map((c) => c[0])).toEqual(["a-new", "a-here"]);
    expect(pull.mock.calls[0][1]).toMatchObject({ preferCloudOverLocal: true });
    expect(pull.mock.calls[1][1]).toMatchObject({
      preferCloudOverLocal: false,
    });
    expect(notices.map((n) => n.key)).toEqual([
      "cloud.arrived:app:a-new",
      "cloud.arrived:job:j-new",
      "cloud.arrived:job:j-mcp",
    ]);
    expect(notices[1].body).toContain("Made in Claude for Signal Desk");
    expect(notices[1].body).toContain("runs on a schedule");
  });

  it("does nothing when everything is already here", async () => {
    await writeCloudArrivalsState(home, {
      baselineAt: "t",
      declinedAppIds: [],
    });
    jobs = [{ id: "j1", name: "J", appIds: ["a-here"] }];
    catalog.mockResolvedValue([entry("a-here", "Here")]);
    cloudJobs.mockResolvedValue([{ id: "j1", appIds: ["a-here"] }]);
    await checkCloudArrivals();
    expect(adopt).not.toHaveBeenCalled();
    expect(pull).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });
});

describe("bringCloudAppHere", () => {
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-arrivals-bring-"));
    localApps = [];
    jobs = [];
    [catalog, adopt, pull].forEach((m) => m.mockReset());
  });

  it("lifts the decline and brings the app here", async () => {
    const { bringCloudAppHere } = await import("./cloudArrivalsRun.js");
    await writeCloudArrivalsState(home, {
      baselineAt: "t",
      declinedAppIds: ["a-new"],
    });
    catalog.mockResolvedValue([entry("a-new", "Signal Desk")]);
    expect(await bringCloudAppHere("a-new")).toEqual({ ok: true });
    expect(adopt).toHaveBeenCalledWith("a-new");
    expect((await readCloudArrivalsState(home)).declinedAppIds).toEqual([]);
  });

  it("refuses apps that aren't the user's own in this workspace", async () => {
    const { bringCloudAppHere } = await import("./cloudArrivalsRun.js");
    catalog.mockResolvedValue([
      { ...entry("a-team", "Team app"), publisherUserId: "other" },
    ]);
    expect((await bringCloudAppHere("a-team")).ok).toBe(false);
    expect(adopt).not.toHaveBeenCalled();
  });
});
