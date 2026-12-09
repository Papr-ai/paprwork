/** Propose's draft prune must count migrations that ran on the team database, not only this copy's ledger. */
import { describe, expect, it } from "vitest";
import { readRealLedgerIds } from "../../../src/gateway/services/syncV3/syncPulledSchemaOwnerMigrations.js";

const rows = (ids: string[]) => ({ rows: ids.map((id) => ({ id })) });

describe("readRealLedgerIds", () => {
  it("adds the team ledger to this copy's own (teammate copy: team-applied migrations are history, not drafts)", async () => {
    const ids = await readRealLedgerIds("/x", async (sql) =>
      sql.includes("_papr_schema_migrations")
        ? rows(["0033_20261130201845_add_contrib", "0009_20261124002000_s1010_acc"])
        : rows(["0040_20261209222633_rel_maint.sql"]),
    );
    expect([...ids!].sort()).toEqual([
      "0009_20261124002000_s1010_acc",
      "0033_20261130201845_add_contrib",
      "0040_20261209222633_rel_maint",
    ]);
  });
  it("own ledger unreadable: null (nothing is moved)", async () => {
    expect(await readRealLedgerIds("/x", async () => null)).toBeNull();
  });
  it("no team ledger table: own ledger only", async () => {
    const ids = await readRealLedgerIds("/x", async (sql) => {
      if (sql.includes("_papr_")) throw new Error("no such table");
      return rows(["0001_a"]);
    });
    expect([...ids!]).toEqual(["0001_a"]);
  });
});
