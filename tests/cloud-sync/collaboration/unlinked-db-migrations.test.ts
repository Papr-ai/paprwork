/** Get updates: a migration for a database this copy doesn't link is skipped, not a failed write. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";

let root = "";
vi.mock("../../../src/core/utils/paprRoot.js", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getPaprRoot: () => root,
  getPaprAppsRoot: () => path.join(root, "apps"),
}));

const APP = "dca047a9-e118-4798-b7ee-e346f474b4d9";
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "papr-unlinked-"));
  const db = (slug: string) => path.join(root, "data", "databases", slug, "data.db");
  await fs.mkdir(path.join(root, "apps", APP), { recursive: true });
  await fs.mkdir(path.join(root, "data"), { recursive: true });
  await fs.writeFile(path.join(root, "data", "databases.json"), JSON.stringify({ databases: {
    "db-4f9d137f": { status: "active", localPath: db("team-data-680") },
    "db-9c092d2b": { status: "active", localPath: db("workpapers891-9c092d2b") },
  } }));
  await fs.writeFile(path.join(root, "apps", APP, "data-sources.json"), JSON.stringify({ sources: [
    { id: "db-4f9d137f:notes", dbId: "db-4f9d137f" }, { id: "db-9c092d2b:wp", dbId: "db-9c092d2b" },
  ] }));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe("isUnlinkedDatabaseMigrationPath", () => {
  it("skips a database the copy doesn't link; keeps linked ones (exact and suffixed) and non-migrations", async () => {
    const { isUnlinkedDatabaseMigrationPath: f } = await import("../../../src/gateway/services/syncV3/syncPulledSchemaOwnerMigrations.js");
    expect(await f(APP, "databases/s5newdb/migrations/0001_20261124230000_init_s5new.sql", root)).toBe(true);
    expect(await f(APP, "databases/s5newdb/migrations/snapshot.json", root)).toBe(true);
    expect(await f(APP, "databases/team-data-680/migrations/0023_20261126040000_e2e_priority.sql", root)).toBe(false);
    expect(await f(APP, "databases/workpapers891/migrations/0002_x.sql", root)).toBe(false);
    expect(await f(APP, "index.html", root)).toBe(false);
  });

  it("no links readable: never skips (old behaviour)", async () => {
    await fs.rm(path.join(root, "apps", APP, "data-sources.json"));
    const { isUnlinkedDatabaseMigrationPath: f } = await import("../../../src/gateway/services/syncV3/syncPulledSchemaOwnerMigrations.js");
    expect(await f(APP, "databases/s5newdb/migrations/0001_a.sql", root)).toBe(false);
  });
});

describe("registryMigrationMatches", () => {
  const mig = (slug: string, f: string) => path.join(root, "data", "databases", slug, "migrations", f);
  it("a migration already in the database folder, same bytes, is not an update (exact + suffixed slug)", async () => {
    const { registryMigrationMatches: m } = await import("../../../src/gateway/services/syncV3/syncPulledSchemaOwnerMigrations.js");
    await fs.mkdir(path.dirname(mig("team-data-680", "x")), { recursive: true });
    await fs.writeFile(mig("team-data-680", "0035_a.sql"), "ALTER TABLE notes ADD a TEXT;\n");
    await fs.mkdir(path.dirname(mig("workpapers891-9c092d2b", "x")), { recursive: true });
    await fs.writeFile(mig("workpapers891-9c092d2b", "0002_b.sql"), "CREATE TABLE b(x);\n");
    expect(await m(APP, "databases/team-data-680/migrations/0035_a.sql", "ALTER TABLE notes ADD a TEXT;\n", root)).toBe(true);
    expect(await m(APP, "databases/workpapers891/migrations/0002_b.sql", "CREATE TABLE b(x);\n", root)).toBe(true);
  });
  it("different bytes or missing file: still an update", async () => {
    const { registryMigrationMatches: m } = await import("../../../src/gateway/services/syncV3/syncPulledSchemaOwnerMigrations.js");
    await fs.mkdir(path.dirname(mig("team-data-680", "x")), { recursive: true });
    await fs.writeFile(mig("team-data-680", "0035_a.sql"), "old\n");
    expect(await m(APP, "databases/team-data-680/migrations/0035_a.sql", "new\n", root)).toBe(false);
    expect(await m(APP, "databases/team-data-680/migrations/0036_c.sql", "x\n", root)).toBe(false);
    expect(await m(APP, "index.html", "x", root)).toBe(false);
  });
});

describe("mirrorLinkedMigrationForPull (teammate on team data)", () => {
  const mig = (slug: string, f: string) => path.join(root, "data", "databases", slug, "migrations", f);
  it("writes the owner's new migration into a linked database's folder, even though this copy doesn't own it", async () => {
    const { mirrorLinkedMigrationForPull: m } = await import("../../../src/gateway/services/syncV3/syncPulledSchemaOwnerMigrations.js");
    const out = await m(APP, "databases/team-data-680/migrations/0041_x_rel_owner.sql", "ALTER TABLE notes ADD o TEXT;\n", { paprRoot: root });
    expect(out.kind).toBe("written");
    expect(await fs.readFile(mig("team-data-680", "0041_x_rel_owner.sql"), "utf8")).toBe("ALTER TABLE notes ADD o TEXT;\n");
    expect((await m(APP, "databases/team-data-680/migrations/0041_x_rel_owner.sql", "ALTER TABLE notes ADD o TEXT;\n", { paprRoot: root })).kind).toBe("unchanged");
  });
  it("suffixed local slug; never writes a database the copy doesn't link; dry run writes nothing", async () => {
    const { mirrorLinkedMigrationForPull: m } = await import("../../../src/gateway/services/syncV3/syncPulledSchemaOwnerMigrations.js");
    expect((await m(APP, "databases/workpapers891/migrations/0003_y.sql", "x\n", { paprRoot: root })).kind).toBe("written");
    expect(await fs.readFile(mig("workpapers891-9c092d2b", "0003_y.sql"), "utf8")).toBe("x\n");
    expect((await m(APP, "databases/s5newdb/migrations/0001_z.sql", "x\n", { paprRoot: root })).kind).toBe("skipped");
    expect((await m(APP, "databases/team-data-680/migrations/0042_d.sql", "x\n", { paprRoot: root, dryRun: true })).kind).toBe("written");
    await expect(fs.access(mig("team-data-680", "0042_d.sql"))).rejects.toThrow();
  });
});
