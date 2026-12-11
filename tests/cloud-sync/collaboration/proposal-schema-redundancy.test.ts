/**
 * Pre-consolidation leftovers (PR #23): a copy still holding 0001…0010 that the
 * publisher squashed into one 0011 migration must not re-propose them.
 */
import { describe, expect, it } from "vitest";

import { buildProposalChangeSet } from "../../../src/gateway/services/cloudSync/contributeChangeSet.js";
import { schemaCheckerFromSnapshot } from "../../../src/gateway/services/cloudSync/proposalSchemaRedundancy.js";

const snapshot = JSON.stringify({
  formatVersion: 1,
  migrations: [{ file: "0011_20261116001605_prep_tables.sql", sha256: "x", rows: [] }],
  schema: [
    "CREATE TABLE gates (gate_id TEXT PRIMARY KEY, approved_at TEXT DEFAULT '', outstanding INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0)",
    "CREATE TABLE documents (id TEXT PRIMARY KEY, link_url TEXT NOT NULL DEFAULT '')",
  ],
  generatedAt: "2026-11-16T00:16:05.000Z",
});

describe("schemaCheckerFromSnapshot", () => {
  const has = schemaCheckerFromSnapshot(snapshot)!;
  it("ADD COLUMN the publisher already has is redundant", () => {
    expect(has("ALTER TABLE gates ADD COLUMN outstanding INTEGER NOT NULL DEFAULT 0;\nALTER TABLE gates ADD COLUMN total INTEGER;")).toBe(true);
  });
  it("CREATE TABLE IF NOT EXISTS for an existing table is redundant", () => {
    expect(has("CREATE TABLE IF NOT EXISTS gates (gate_id TEXT PRIMARY KEY);")).toBe(true);
  });
  it("a genuinely new column is not", () => {
    expect(has("ALTER TABLE documents ADD COLUMN cred_user TEXT NOT NULL DEFAULT '';")).toBe(false);
  });
  it("data statements are never judged redundant", () => {
    expect(has("UPDATE gates SET total = 0;")).toBe(false);
  });
  it("no snapshot → no checker", () => {
    expect(schemaCheckerFromSnapshot(undefined)).toBeNull();
    expect(schemaCheckerFromSnapshot("not json")).toBeNull();
  });
});

describe("buildProposalChangeSet with alreadyInSchema", () => {
  it("leaves out leftovers, keeps real new migrations", () => {
    const changes = buildProposalChangeSet([
      {
        repoDir: "databases/prep/migrations",
        kind: "migrations",
        base: new Map([["snapshot.json", snapshot]]),
        local: new Map([
          ["0007_gate_outstanding.sql", "ALTER TABLE gates ADD COLUMN outstanding INTEGER NOT NULL DEFAULT 0;"],
          ["0012_20261201000000_creds.sql", "ALTER TABLE documents ADD COLUMN cred_user TEXT;"],
        ]),
        appliedIds: new Set(["0007_gate_outstanding", "0012_20261201000000_creds"]),
        alreadyInSchema: schemaCheckerFromSnapshot(snapshot)!,
      },
    ]);
    expect(changes.redundant).toEqual(["databases/prep/migrations/0007_gate_outstanding.sql"]);
    expect([...changes.writes.keys()]).toEqual(["databases/prep/migrations/0012_20261201000000_creds.sql"]);
  });
});
