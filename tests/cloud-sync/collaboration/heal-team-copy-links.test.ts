import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { healTeamCopyLinks, usedByAnotherTeamCopy } from "../../../src/gateway/services/healTeamCopyLinks.js";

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
    const fix = await healTeamCopyLinks("app-1", { appsRoot: root, publisherDataSources: publisher, skipSideEffects: true, isDraftDb: () => false, backupDir: path.join(root, "bk") });
    expect(fix?.dropped).toEqual([{ alias: "audit", dbId: "db-f87" }]);
    const after = JSON.parse(await fs.readFile(path.join(dir, "data-sources.json"), "utf8"));
    expect(after.sources.map((s: { dbId: string }) => s.dbId)).toEqual(["db-c78", "db-9"]);
    // Backup of the previous file was written first.
    const bk = await fs.readdir(path.join(root, "bk"));
    expect(bk).toHaveLength(1);
    expect(JSON.parse(await fs.readFile(path.join(root, "bk", bk[0]), "utf8")).before).toContain("db-f87");
    // Idempotent.
    expect(await healTeamCopyLinks("app-1", { appsRoot: root, publisherDataSources: publisher, skipSideEffects: true, isDraftDb: () => false, backupDir: path.join(root, "bk") })).toBeNull();
  });

  it("no false positives", async () => {
    const no = () => false;
    const opts = (root: string, pub = publisher, isDraftDb = no) => ({ appsRoot: root, publisherDataSources: pub, skipSideEffects: true, isDraftDb, backupDir: path.join(root, "bk") });
    // Lone link under the publisher's name (no duplicate): not dropped by the repair.
    let a = await app("shared", [{ id: "db-f87:audit", dbId: "db-f87", alias: "audit", dbPath: "/f" }]);
    expect(await healTeamCopyLinks("app-1", opts(a.root))).toBeNull();
    // A collaborator's own draft database that reuses the name.
    a = await app("shared", bad);
    expect(await healTeamCopyLinks("app-1", opts(a.root, publisher, (id) => id === "db-f87"))).toBeNull();
    // Job link sharing a name with a publisher database link.
    a = await app("shared", [bad[1], { id: "job-7:auto-discovered", jobId: "job-7", alias: "audit", dbPath: "/j" }]);
    expect(await healTeamCopyLinks("app-1", opts(a.root))).toBeNull();
    // Publisher name only on a JOB link: a database link with that name is fine.
    const jobPub = JSON.stringify({ sources: [{ id: "job-1:x", jobId: "job-1", alias: "audit", dbPath: "" }] });
    a = await app("shared", [{ id: "db-f87:audit", dbId: "db-f87", alias: "audit", dbPath: "/f" }]);
    expect(await healTeamCopyLinks("app-1", opts(a.root, jobPub))).toBeNull();
    // Same database under a second name: allowed.
    a = await app("shared", [bad[1], { id: "db-c78:audit2", dbId: "db-c78", alias: "audit2", dbPath: "/c" }]);
    expect(await healTeamCopyLinks("app-1", opts(a.root))).toBeNull();
  });

  it("older track installs without databasePolicy are not touched", async () => {
    const { root, dir } = await app("shared", bad);
    const p = path.join(dir, "papr-cloud-lineage.json");
    const l = JSON.parse(await fs.readFile(p, "utf8"));
    delete l.databasePolicy;
    await fs.writeFile(p, JSON.stringify(l));
    expect(await healTeamCopyLinks("app-1", { appsRoot: root, publisherDataSources: publisher, skipSideEffects: true, isDraftDb: () => false, backupDir: path.join(root, "bk") })).toBeNull();
  });

  it("a database another team copy uses is never this copy's draft", async () => {
    const { root } = await app("shared", bad);
    const other = path.join(root, "dale-app");
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(
      path.join(other, "papr-cloud-lineage.json"),
      JSON.stringify({ schemaVersion: "1.2.0", lineageId: "d", mode: "track", databasePolicy: "shared", installedAt: "2026-11-01T00:00:00Z", teamDbIds: ["db-f87"], source: { orgId: "o", namespaceId: "n", userId: "dale", appId: "q", slug: "t" } }),
    );
    expect(usedByAnotherTeamCopy(root, "app-1", "db-f87")).toBe(true);
    expect(usedByAnotherTeamCopy(root, "app-1", "db-9")).toBe(false);
    // app-1 links db-f87 too (no teamDbIds → read from its data-sources).
    expect(usedByAnotherTeamCopy(root, "dale-app", "db-f87")).toBe(true);
    expect(usedByAnotherTeamCopy(root, "dale-app", "db-nobody")).toBe(false);
  });

  it("dry run changes nothing", async () => {
    const { root, dir } = await app("shared", bad);
    const before = await fs.readFile(path.join(dir, "data-sources.json"), "utf8");
    const fix = await healTeamCopyLinks("app-1", { appsRoot: root, publisherDataSources: publisher, dryRun: true, isDraftDb: () => false, backupDir: path.join(root, "bk") });
    expect(fix?.dropped).toHaveLength(1);
    expect(await fs.readFile(path.join(dir, "data-sources.json"), "utf8")).toBe(before);
  });

  it("never touches a copy on its own data", async () => {
    const { root } = await app("forked", bad);
    expect(await healTeamCopyLinks("app-1", { appsRoot: root, publisherDataSources: publisher, skipSideEffects: true })).toBeNull();
  });
});
