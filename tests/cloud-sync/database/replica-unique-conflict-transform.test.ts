/**
 * One clashing row must not block a replica's sync.
 *
 * Two desktops add the same flag (same UNIQUE values) under different counting ids. Replaying
 * the local insert after a pull used to fail with "UNIQUE constraint failed" and wedge every
 * later change behind it (Release Desk, 2026-11-30). The transform rewrites such inserts to
 * skip when ANOTHER row already holds those unique values, and keeps "same id = later wins".
 * The SQL runs here against real SQLite.
 */

import Database from "better-sqlite3";
import { describe, it, expect } from "vitest";
import {
  buildConflictPlan,
  landedQuery,
  makeConflictTransform,
  partialWhere,
  readSchema,
  upsertOrSkipStatement,
} from "../../../src/gateway/services/tursoReplica/replicaUniqueConflictTransform";

function open(ddl: string[]) {
  const db = new Database(":memory:");
  for (const sql of ddl) db.exec(sql);
  const all = async (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
  return { db, all };
}

async function planFor(ddl: string[]) {
  const { db, all } = open(ddl);
  return { db, plan: buildConflictPlan(await readSchema(all)) };
}

const FLAGS = [
  "CREATE TABLE flags (id INTEGER PRIMARY KEY AUTOINCREMENT, pr TEXT, type TEXT, source TEXT, who TEXT)",
  "CREATE UNIQUE INDEX flags_auto ON flags(pr, type) WHERE source = 'auto'",
];

function replay(db: Database.Database, plan: ReturnType<typeof buildConflictPlan>, table: string, after: Record<string, unknown>) {
  const result = makeConflictTransform(() => plan, () => {})({ changeType: "insert", tableName: table, after });
  if (!result || result.operation !== "rewrite") throw new Error("expected a rewrite");
  db.prepare(result.stmt.sql).run(...(result.stmt.values as unknown[]));
}

describe("buildConflictPlan / readSchema", () => {
  it("plans tables with a primary key plus another unique rule, including partial indexes", async () => {
    const { plan } = await planFor([
      ...FLAGS,
      "CREATE TABLE plain (id INTEGER PRIMARY KEY, x TEXT)",
      "CREATE TABLE inline (id TEXT PRIMARY KEY, email TEXT UNIQUE)",
      "CREATE TABLE norowid_pk (a TEXT, b TEXT, PRIMARY KEY (a, b))",
    ]);
    expect([...plan.keys()].sort()).toEqual(["flags", "inline"]);
    expect(plan.get("flags")).toEqual({ pk: ["id"], unique: [{ columns: ["pr", "type"], where: "source = 'auto'" }] });
    expect(plan.get("inline")!.unique[0]).toEqual({ columns: ["email"], where: null });
  });

  it("skips expression indexes and tables without an explicit primary key", async () => {
    const { plan } = await planFor([
      "CREATE TABLE e (id INTEGER PRIMARY KEY, name TEXT)",
      "CREATE UNIQUE INDEX e_lower ON e(lower(name))",
      "CREATE TABLE nopk (a TEXT UNIQUE)",
    ]);
    expect(plan.size).toBe(0);
  });

  it("reads the WHERE of a partial index", () => {
    expect(partialWhere("CREATE UNIQUE INDEX i ON t(a, b) WHERE source = 'auto'")).toBe("source = 'auto'");
    expect(partialWhere("CREATE UNIQUE INDEX i ON t(a)")).toBeNull();
  });
});

describe("replayed insert (the Release Desk case)", () => {
  it("skips a local flag another device already added under a different id, instead of failing", async () => {
    const { db, plan } = await planFor(FLAGS);
    db.prepare("INSERT INTO flags (id, pr, type, source, who) VALUES (3, 'memory#634', 'unverified_dev', 'auto', 'A')").run();
    expect(() =>
      db.prepare("INSERT INTO flags (id, pr, type, source, who) VALUES (1, 'memory#634', 'unverified_dev', 'auto', 'B')").run(),
    ).toThrow(/UNIQUE/);
    replay(db, plan, "flags", { id: 1, pr: "memory#634", type: "unverified_dev", source: "auto", who: "B" });
    expect(db.prepare("SELECT id, who FROM flags").all()).toEqual([{ id: 3, who: "A" }]);
    const q = landedQuery({ table: "flags", after: { id: 1, pr: "memory#634", type: "unverified_dev", source: "auto", who: "B" } });
    expect(db.prepare(q.sql).all(...q.values)).toEqual([]); // reported as skipped
  });

  it("still inserts rows outside a partial index (manual flags can repeat)", async () => {
    const { db, plan } = await planFor(FLAGS);
    db.prepare("INSERT INTO flags (id, pr, type, source, who) VALUES (3, 'm#1', 'break_glass', 'manual', 'A')").run();
    replay(db, plan, "flags", { id: 4, pr: "m#1", type: "break_glass", source: "manual", who: "B" });
    expect(db.prepare("SELECT id FROM flags ORDER BY id").all()).toEqual([{ id: 3 }, { id: 4 }]);
  });

  it("keeps 'same id, later wins' when the row exists under the same id", async () => {
    const { db, plan } = await planFor(FLAGS);
    db.prepare("INSERT INTO flags (id, pr, type, source, who) VALUES (1, 'm#1', 'x', 'auto', 'A')").run();
    replay(db, plan, "flags", { id: 1, pr: "m#1", type: "x", source: "auto", who: "B" });
    expect(db.prepare("SELECT id, who FROM flags").all()).toEqual([{ id: 1, who: "B" }]);
  });

  it("inserts normally when nothing clashes", async () => {
    const { db, plan } = await planFor(FLAGS);
    replay(db, plan, "flags", { id: 7, pr: "m#2", type: "x", source: "auto", who: "B" });
    expect(db.prepare("SELECT id FROM flags").all()).toEqual([{ id: 7 }]);
  });

  it("treats NULLs as never clashing, like SQLite's UNIQUE", async () => {
    const { db, plan } = await planFor(["CREATE TABLE u (id TEXT PRIMARY KEY, email TEXT UNIQUE)"]);
    db.prepare("INSERT INTO u VALUES ('a', NULL)").run();
    replay(db, plan, "u", { id: "b", email: null });
    expect(db.prepare("SELECT count(*) AS n FROM u").get()).toEqual({ n: 2 });
  });

  it("quotes odd table and column names", async () => {
    const { db, plan } = await planFor(['CREATE TABLE "my table" ("the id" TEXT PRIMARY KEY, "e""mail" TEXT UNIQUE)']);
    db.prepare(`INSERT INTO "my table" VALUES ('a', 'x@y')`).run();
    replay(db, plan, "my table", { "the id": "b", 'e"mail': "x@y" });
    expect(db.prepare(`SELECT "the id" AS id FROM "my table"`).all()).toEqual([{ id: "a" }]);
  });
});

describe("makeConflictTransform", () => {
  it("leaves updates, deletes and unplanned tables to the engine", async () => {
    const { plan } = await planFor(FLAGS);
    const t = makeConflictTransform(() => plan, () => {});
    expect(t({ changeType: "update", tableName: "flags", after: { id: 1 } })).toBeNull();
    expect(t({ changeType: "delete", tableName: "flags" })).toBeNull();
    expect(t({ changeType: "insert", tableName: "other", after: { id: 1 } })).toBeNull();
  });

  it("returns null when the insert lacks the unique columns", async () => {
    const { plan } = await planFor(FLAGS);
    expect(upsertOrSkipStatement("flags", plan.get("flags")!, { id: 1, who: "x" })).toBeNull();
  });
});
