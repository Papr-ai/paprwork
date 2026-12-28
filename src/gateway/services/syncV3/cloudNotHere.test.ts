import { describe, expect, it } from "vitest";
import { planCloudNotHere, planItemKeys, summarizeCloudJob } from "./cloudNotHere.js";

const base = {
  userId: "me",
  namespaceId: "ns1",
  localAppIds: new Set(["here"]),
  localJobIds: new Set(["local-job"]),
  deletedJobIds: new Set(["deleted-job"]),
};

describe("planCloudNotHere", () => {
  it("lists only my apps in this workspace that aren't here, never anyone else's", () => {
    const plan = planCloudNotHere({
      ...base,
      catalog: [
        { appId: "mine", namespaceId: "ns1", publisherUserId: "me", name: "Mine" },
        { appId: "here", namespaceId: "ns1", publisherUserId: "me", name: "Here" },
        { appId: "teammate", namespaceId: "ns1", publisherUserId: "them", name: "Team app" },
        { appId: "other-ws", namespaceId: "ns2", publisherUserId: "me", name: "Other workspace" },
      ],
      cloudJobs: [],
    });
    expect(plan.apps.map((a) => a.appId)).toEqual(["mine"]);
  });

  it("lists jobs through their app: a missing app's, or new for an app here; skips loose and internal jobs", () => {
    const plan = planCloudNotHere({
      ...base,
      catalog: [{ appId: "mine", namespaceId: "ns1", publisherUserId: "me", name: "Mine" }],
      cloudJobs: [
        { id: "j-missing-app", name: "A", appIds: ["mine"] },
        { id: "j-new", name: "B", appIds: ["here"], origin: "mcp", schedule: { enabled: true, cron: "0 7 * * *" } },
        { id: "j-loose", name: "C", appIds: ["__standalone__"] },
        { id: "j-other-ws", name: "F", appIds: ["someone-elses-app"] },
        { id: "deleg", name: "Delegation: Product Architect", type: "subagent", appIds: ["here"] },
        { id: "workspace-chat-x", name: "Main Agent", type: "agent", appIds: ["here"] },
        { id: "local-job", name: "D", appIds: ["here"] },
        { id: "deleted-job", name: "E", appIds: ["here"] },
        { name: "no id" },
      ],
    });
    expect(plan.apps[0]!.jobs.map((j) => j.id)).toEqual(["j-missing-app"]);
    expect(plan.jobs.map((j) => j.id)).toEqual(["j-new"]);
    expect(plan.jobs[0]!.madeIn).toBe("Claude");
    expect(plan.jobs[0]!.schedule).toEqual({ enabled: true, cron: "0 7 * * *" });
    expect(planItemKeys(plan).sort()).toEqual(["app:mine", "job:j-missing-app", "job:j-new"]);
  });
});

describe("summarizeCloudJob", () => {
  it("shows what a job would do: keys, command, where it runs", () => {
    const s = summarizeCloudJob({
      id: "j",
      type: "python",
      command: "python3 code/run.py " + "x".repeat(400),
      requiredKeys: ["OPENAI_API_KEY", { name: "GMAIL_TOKEN" }],
      executionCapability: "cloud-preferred",
    });
    expect(s?.requiredKeys).toEqual(["OPENAI_API_KEY", "GMAIL_TOKEN"]);
    expect(s?.command.length).toBe(300);
    expect(s?.runsInCloud).toBe(true);
    expect(s?.madeIn).toBe("the cloud");
  });
});
