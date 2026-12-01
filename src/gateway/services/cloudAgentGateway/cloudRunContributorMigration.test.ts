import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";

const mintMock = vi.fn();
vi.mock("./catalogAppDatabases.js", () => ({ mintToken: (...a: unknown[]) => mintMock(...a) }));
vi.mock("./cloudAppWriterDebouncedPush.js", () => ({ notifyCloudSandboxAppSave: () => undefined }));

// #1188: a Contributor's schema change in a cloud run goes into the proposal, not the team's data.
describe("contributor schema change in a cloud run", () => {
  let base: string;
  let home: string;
  let primaryFile: string;
  const saved = { ...process.env };

  beforeEach(async () => {
    vi.resetModules();
    base = await fs.mkdtemp(path.join(os.tmpdir(), "cloudrun-contrib-"));
    home = path.join(base, "papr-cloud-session", "s-1", "Papr");
    await fs.mkdir(path.join(home, "data"), { recursive: true });
    process.env.HOME = base;
    process.env.PAPR_HOME = home;
    process.env.GATEWAY_MODE = "cloud_agent";
    process.env.CLOUD_SYNC_ENABLED = "false";
    primaryFile = path.join(base, "primary.db");
    mintMock.mockReset().mockResolvedValue({ url: `file:${primaryFile}`, authToken: "t" });
  });
  afterEach(async () => {
    process.env = { ...saved };
    await fs.rm(base, { recursive: true, force: true });
  });

  async function setup(push: "main" | "proposal") {
    const { createDatabaseTool } = await import("../../../core/tools/databases.js");
    const created = (await (createDatabaseTool.execute as any)({ name: "Team Notes" })).data;
    const { paprDbCreateMigration } = await import("../tursoReplica/PaprDbService.js");
    await paprDbCreateMigration({ dbId: created.dbId, name: "init", sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);" });
    const app = path.join(home, "apps", "app-1");
    await fs.mkdir(app, { recursive: true });
    await fs.writeFile(path.join(app, "index.html"), "<p/>");
    const { writeProposalBaseline } = await import("./appAgentProposal.js");
    await writeProposalBaseline(home, "app-1", "a".repeat(40));
    const { setCloudRunCodePolicy } = await import("./cloudRunCodePolicy.js");
    setCloudRunCodePolicy(push, "app-1");
    return { created, paprDbCreateMigration };
  }

  const columns = async () => {
    const primary = createClient({ url: `file:${primaryFile}` });
    const r = await primary.execute("PRAGMA table_info(notes)");
    primary.close();
    return r.rows.map((x) => String(x.name));
  };

  it("Contributor: file lands in the proposal, the team's database is unchanged", async () => {
    const { created, paprDbCreateMigration } = await setup("proposal");
    const out = await paprDbCreateMigration({ dbId: created.dbId, name: "add_tag", sql: "ALTER TABLE notes ADD COLUMN tag TEXT;" });
    expect(out.apply).toBeUndefined();
    expect(out.note).toMatch(/proposal/);
    expect(await columns()).toEqual(["id", "body"]);

    const { collectAppProposalChanges } = await import("./appAgentProposal.js");
    const changes = await collectAppProposalChanges(home, "app-1");
    const paths = changes?.files.map((f) => f.path) ?? [];
    expect(paths).toEqual([`databases/team-notes/migrations/${out.fileName}`]);
    expect(changes?.files[0]?.content).toContain("ADD COLUMN tag");

    const { paprDbApplyMigration } = await import("../tursoReplica/PaprDbService.js");
    await expect(paprDbApplyMigration({ dbId: created.dbId, migrationId: out.migrationId })).rejects.toThrow(/proposal/);
  });

  it("Maintainer / Admin: applies to the team's database as before", async () => {
    const { created, paprDbCreateMigration } = await setup("main");
    await paprDbCreateMigration({ dbId: created.dbId, name: "add_tag", sql: "ALTER TABLE notes ADD COLUMN tag TEXT;" });
    expect(await columns()).toEqual(["id", "body", "tag"]);
  });
});
