import { describe, expect, it } from "vitest";
import { createClient } from "@libsql/client";
import { aclPrincipals, AclReadError, assertTableName, buildAclReadSql } from "./aclRead.js";

const COLS = ["id", "title", "owner_id", "_acl"];

describe("aclPrincipals (mirrors caller_principals in backendDbHelper.py)", () => {
  it("user id + every role up to theirs + team", () => {
    expect(aclPrincipals({ userId: "u1", role: "contributor", teamMember: true })).toEqual(["u1", "role:viewer", "role:contributor", "team"]);
  });
  it("anonymous or malformed id gets nothing", () => {
    expect(aclPrincipals({})).toEqual([]);
    expect(aclPrincipals({ userId: "bad id'" })).toEqual([]);
  });
});

describe("buildAclReadSql", () => {
  it("filters by _acl for a normal caller and hides the _acl column", () => {
    const { sql, args, filtered } = buildAclReadSql({ table: "notes" }, COLS, { userId: "u1", role: "viewer" });
    expect(filtered).toBe(true);
    expect(sql).toBe(
      `SELECT "id", "title", "owner_id" FROM "notes" WHERE ("_acl" IS NULL OR json_extract("_acl", '$."*".read') = 1 OR json_extract("_acl", ?) = 1 OR json_extract("_acl", ?) = 1) LIMIT 100`,
    );
    expect(args).toEqual(['$."u1".read', '$."role:viewer".read']);
  });

  it("owner/Admin read every row", () => {
    const { sql, filtered } = buildAclReadSql({ table: "notes" }, COLS, { userId: "u1", fullAccess: true });
    expect(filtered).toBe(false);
    expect(sql).not.toContain("_acl");
  });

  it("table without _acl: only owner/Admin", () => {
    expect(() => buildAclReadSql({ table: "secrets" }, ["id", "v"], { userId: "u1", role: "viewer" })).toThrow(AclReadError);
    expect(buildAclReadSql({ table: "secrets" }, ["id", "v"], { userId: "u1", fullAccess: true }).sql).toBe(`SELECT "id", "v" FROM "secrets" LIMIT 100`);
  });

  it("rejects unknown columns and operators — no SQL from the caller", () => {
    const c = { userId: "u1" };
    expect(() => buildAclReadSql({ table: "notes", columns: ["id) UNION SELECT 1 --"] }, COLS, c)).toThrow(/Unknown column/);
    expect(() => buildAclReadSql({ table: "notes", where: [{ column: "nope", value: 1 }] }, COLS, c)).toThrow(/Unknown column/);
    expect(() => buildAclReadSql({ table: "notes", where: [{ column: "id", op: "OR 1=1" as never, value: 1 }] }, COLS, c)).toThrow(/operator/);
    expect(() => buildAclReadSql({ table: "notes", orderBy: { column: "x" } }, COLS, c)).toThrow(/Unknown column/);
  });

  it("never exposes the _acl column, even to the owner", () => {
    for (const c of [{ userId: "u1" }, { userId: "u1", fullAccess: true }]) {
      expect(() => buildAclReadSql({ table: "notes", columns: ["_acl"] }, COLS, c)).toThrow(/can't be read/);
      expect(() => buildAclReadSql({ table: "notes", where: [{ column: "_ACL", op: "like", value: "%u2%" }] }, COLS, c)).toThrow(/can't be read/);
      expect(() => buildAclReadSql({ table: "notes", orderBy: { column: "_acl" } }, COLS, c)).toThrow(/can't be read/);
    }
  });

  it("filters, order and limit cap", () => {
    const { sql, args } = buildAclReadSql(
      { table: "notes", columns: ["title"], where: [{ column: "owner_id", op: "in", value: ["a", "b"] }, { column: "title", op: "is_null" }], orderBy: { column: "id", desc: true }, limit: 9999 },
      COLS,
      { userId: "u1", fullAccess: true },
    );
    expect(sql).toBe(`SELECT "title" FROM "notes" WHERE "owner_id" IN (?, ?) AND "title" IS NULL ORDER BY "id" DESC LIMIT 500`);
    expect(args).toEqual(["a", "b"]);
  });

  it("table names: plain only, never engine tables", () => {
    expect(assertTableName("notes")).toBe("notes");
    expect(() => assertTableName("notes; DROP")).toThrow();
    expect(() => assertTableName("_papr_sync_meta")).toThrow(/internal/);
    expect(() => assertTableName("sqlite_master")).toThrow(/internal/);
  });
});

describe("against SQLite: each caller sees what acl_read_filter would give them", () => {
  it("own, shared, role, team, public, legacy", async () => {
    const db = createClient({ url: ":memory:" });
    await db.execute(`CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT, _acl TEXT)`);
    const rows: Array<[number, string, string | null]> = [
      [1, "mine", JSON.stringify({ u1: { read: true, write: true } })],
      [2, "theirs", JSON.stringify({ u2: { read: true, write: true } })],
      [3, "shared with u1", JSON.stringify({ u2: { read: true }, u1: { read: true } })],
      [4, "contributors+", JSON.stringify({ u2: { read: true }, "role:contributor": { read: true } })],
      [5, "team", JSON.stringify({ u2: { read: true }, team: { read: true } })],
      [6, "public", JSON.stringify({ u2: { read: true }, "*": { read: true } })],
      [7, "legacy", null],
    ];
    for (const r of rows) await db.execute({ sql: "INSERT INTO notes VALUES (?, ?, ?)", args: r });
    const ids = async (caller: Parameters<typeof buildAclReadSql>[2]) => {
      const { sql, args } = buildAclReadSql({ table: "notes", columns: ["id"], orderBy: { column: "id" } }, ["id", "title", "_acl"], caller);
      return (await db.execute({ sql, args })).rows.map((r) => Number(r.id));
    };
    expect(await ids({ userId: "u1", role: "viewer" })).toEqual([1, 3, 6, 7]);
    expect(await ids({ userId: "u1", role: "contributor" })).toEqual([1, 3, 4, 6, 7]);
    expect(await ids({ userId: "u3", role: "maintainer", teamMember: true })).toEqual([4, 5, 6, 7]);
    expect(await ids({ userId: "u9", fullAccess: true })).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});
