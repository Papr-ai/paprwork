import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { healTeamCopyLinks } from "../../../src/gateway/services/healTeamCopyLinks.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function app(policy: "shared" | "forked", sources: unknown[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "heal-links-"));
  dirs.push(root);
  const dir = path.join(root, "app-1");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "papr-cloud-lineage.json"),
    JSON.stringify({
      schemaVersion: "1.2.0",
      lineageId: "l",
      mode: "track",
      databasePolicy: policy,
      installedAt: "2026-11-01T00:00:00Z",
      source: { orgId: "o", namespaceId: "n", userId: "u", appId: "p", slug: "s" },
    }),
  );
  await fs.writeFile(path.join(dir, "data-sources.json"), JSON.stringify({ sources }));
  return { root, dir };
}

const publisher = JSON.stringify({ sources: [{ id: "db-c78:audit", dbId: "db-c78", alias: "audit", dbPath: "" }] });
const bad = [
  { id: "db-f87:audit", dbId: "db-f87", alias: "audit", dbPath: "/f" },
  { id: "db-c78:audit", dbId: "db-c78", alias: "audit", dbPath: "/c" },
  { id: "db-9:mine", dbId: "db-9", alias: "mine", dbPath: "/m" },
];

describe("healTeamCopyLinks", () => {
  it("drops the link that gives a publisher name to another database on a team copy", async () => {
    const { root, dir } = await app("shared", bad);
    const fix = await healTeamCopyLinks("app-1", { appsRoot: root, publisherDataSources: publisher, skipSideEffects: true });
    expect(fix?.dropped).toEqual([{ alias: "audit", dbId: "db-f87" }]);
    const after = JSON.parse(await fs.readFile(path.join(dir, "data-sources.json"), "utf8"));
    expect(after.sources.map((s: { dbId: string }) => s.dbId)).toEqual(["db-c78", "db-9"]);
    // Idempotent.
    expect(await healTeamCopyLinks("app-1", { appsRoot: root, publisherDataSources: publisher, skipSideEffects: true })).toBeNull();
  });

  it("never touches a copy on its own data", async () => {
    const { root } = await app("forked", bad);
    expect(await healTeamCopyLinks("app-1", { appsRoot: root, publisherDataSources: publisher, skipSideEffects: true })).toBeNull();
  });
});
