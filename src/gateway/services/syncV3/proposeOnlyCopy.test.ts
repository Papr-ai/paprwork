import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let root: string;
vi.mock("../../../core/utils/paprRoot.js", async (orig) => ({
  ...(await orig<object>()),
  getPaprAppsRoot: () => root,
}));
const { isProposeOnlyCopy } = await import("./appSyncV3StatusReport.js");

const write = async (appId: string, lineage: object) => {
  await fs.mkdir(path.join(root, appId), { recursive: true });
  await fs.writeFile(path.join(root, appId, "papr-cloud-lineage.json"), JSON.stringify(lineage));
};
const source = { orgId: "o", namespaceId: "n", userId: "u", appId: "src", slug: "s" };

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "propose-only-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("isProposeOnlyCopy", () => {
  it("linked copy on the team's data: proposals only", async () => {
    await write("a", { schemaVersion: "1.2.0", lineageId: "l", mode: "track", source, databasePolicy: "shared" });
    expect(await isProposeOnlyCopy("a")).toBe(true);
  });
  it("copy on its own data, plain fork, or the owner's app: publishes normally", async () => {
    await write("b", { schemaVersion: "1.2.0", lineageId: "l", mode: "track", source, databasePolicy: "forked" });
    await write("c", { schemaVersion: "1.2.0", lineageId: "l", mode: "fork", source });
    expect(await isProposeOnlyCopy("b")).toBe(false);
    expect(await isProposeOnlyCopy("c")).toBe(false);
    expect(await isProposeOnlyCopy("owner-app")).toBe(false);
  });
});
