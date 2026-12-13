/**
 * "0001_baseline was applied to the cloud database but its schema didn't verify".
 *
 * Papr writes an empty 0001_baseline.sql ("-- registry database baseline") into
 * every registry database's migrations folder. A Maintainer/Admin's "Publish
 * now" used to carry it as a new migration, apply it on the cloud, then fail to
 * verify it (no ops to check) and block the publish.
 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import { buildProposalChangeSet, type ProposalTree } from "./contributeChangeSet.js";
import { proposalMigrationsFromWrites, publishProposalMigrations, type PublishMigrationsDeps } from "./publishProposalMigrations.js";
import { applyAndRecordMigrationOnTursoPrimary } from "../jobs/jobMigrationTursoSync.js";
import { migrationSatisfiedOnRemote } from "../jobs/jobMigrationLedgerSync.js";

const PLACEHOLDER = "-- registry database baseline\n";

function migrationRoot(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "papr-baseline-"));
  mkdirSync(path.join(root, "migrations"), { recursive: true });
  for (const [name, sql] of Object.entries(files)) writeFileSync(path.join(root, "migrations", name), sql);
  return root;
}

function deps(remote: ReturnType<typeof createClient>): PublishMigrationsDeps {
  return {
    checkAllowed: async () => ({ allowed: true }),
    resolveTarget: () => ({ tursoDatabase: "d-x", source: { id: "s", type: "sqlite", dbId: "db-x", alias: "p", dbPath: "", tables: [], linkedAt: "" } as never }),
    online: () => true,
    pushPending: async () => ({ ok: true }),
    applyOnCloud: async (_db, r, id) => (await applyAndRecordMigrationOnTursoPrimary(remote, r, id)).applied,
    verifyOnCloud: (_db, r, id) => migrationSatisfiedOnRemote(remote, r, id),
    pull: async () => {},
  };
}

describe("empty 0001_baseline placeholder on Publish now", () => {
  it("publishes: the placeholder is recorded, not verified", async () => {
    const root = migrationRoot({ "0001_baseline.sql": PLACEHOLDER, "0002_t.sql": "CREATE TABLE t (id TEXT PRIMARY KEY);" });
    const remote = createClient({ url: `file:${path.join(root, "remote.db")}` });
    try {
      const result = await publishProposalMigrations(
        [
          { dbId: "db-x", migrationRoot: root, migrationId: "0001_baseline" },
          { dbId: "db-x", migrationRoot: root, migrationId: "0002_t" },
        ],
        deps(remote),
      );
      expect(result).toEqual({ published: true, migrated: ["0001_baseline", "0002_t"] });
    } finally {
      remote.close();
    }
  });

  it("still fails when a real migration doesn't verify", async () => {
    const root = migrationRoot({ "0002_t.sql": "CREATE TABLE t (id TEXT PRIMARY KEY);" });
    const remote = createClient({ url: `file:${path.join(root, "remote.db")}` });
    try {
      const d = deps(remote);
      d.verifyOnCloud = async () => false;
      await expect(
        publishProposalMigrations([{ dbId: "db-x", migrationRoot: root, migrationId: "0002_t" }], d),
      ).rejects.toThrow("0002_t was applied to the cloud database but its schema didn't verify");
    } finally {
      remote.close();
    }
  });

  it("is left out of the proposal; a 0001_baseline with real SQL is not", () => {
    const repoDir = "data/databases/gtm/migrations";
    const tree = (baseline: string): ProposalTree => ({
      repoDir,
      kind: "migrations",
      base: new Map([["0002_init.sql", "CREATE TABLE t (id INTEGER);"]]),
      local: new Map([
        ["0001_baseline.sql", baseline],
        ["0002_init.sql", "CREATE TABLE t (id INTEGER);"],
      ]),
      appliedIds: new Set(["0001_baseline", "0002_init"]),
    });
    const trees = [{ repoRelativeDir: repoDir, dbId: "db-x", migrationRoot: "/r" }];

    const empty = buildProposalChangeSet([tree(PLACEHOLDER)]);
    expect([...empty.writes.keys()]).toEqual([]);
    expect(empty.unapplied).toEqual([]);
    expect(proposalMigrationsFromWrites(empty.writes.keys(), trees)).toEqual([]);

    const real = buildProposalChangeSet([tree("CREATE TABLE b (id INTEGER);")]);
    expect(proposalMigrationsFromWrites(real.writes.keys(), trees).map((m) => m.migrationId)).toEqual(["0001_baseline"]);
  });
});
