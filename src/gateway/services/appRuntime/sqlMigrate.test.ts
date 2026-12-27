import { describe, expect, it } from "vitest";
import { assertMigrateSql, canAuthorJobs, canMigrateSchema } from "./sqlValidation.js";

describe("assertMigrateSql", () => {
  it.each([
    "CREATE TABLE leads (id TEXT PRIMARY KEY, name TEXT)",
    "create table if not exists leads (id text primary key);",
    "CREATE INDEX idx_leads_name ON leads(name)",
    "CREATE UNIQUE INDEX IF NOT EXISTS u ON leads(email)",
    "ALTER TABLE leads ADD COLUMN score INTEGER DEFAULT 0",
    "alter table leads add note text",
    "CREATE TABLE t (id TEXT PRIMARY KEY, note TEXT DEFAULT 'a;b')",
  ])("allows %s", (sql) => expect(() => assertMigrateSql(sql)).not.toThrow());

  it.each([
    "DROP TABLE leads",
    "ALTER TABLE leads DROP COLUMN score",
    "ALTER TABLE leads RENAME TO old",
    "ALTER TABLE leads RENAME COLUMN a TO b",
    "CREATE TABLE x AS SELECT * FROM leads",
    "CREATE TABLE a (id TEXT); DROP TABLE leads",
    "DELETE FROM leads",
    "CREATE TABLE a (id TEXT) -- hi",
    "CREATE VIEW v AS SELECT 1",
    "CREATE TRIGGER t AFTER INSERT ON leads BEGIN DELETE FROM leads; END",
  ])("rejects %s", (sql) => expect(() => assertMigrateSql(sql)).toThrow());
});

describe("canMigrateSchema", () => {
  it("publisher and writing team yes; contributors propose; viewer and anonymous links no", () => {
    expect(canMigrateSchema({ mode: "owner", canWrite: true })).toBe(true);
    for (const role of [undefined, "viewer", "contributor"]) {
      expect(canMigrateSchema({ mode: "team", canWrite: true, role })).toBe(false);
    }
    for (const role of ["maintainer", "admin"]) {
      expect(canMigrateSchema({ mode: "team", canWrite: true, role })).toBe(true);
    }
    expect(canMigrateSchema({ mode: "team", canWrite: false })).toBe(false);
    expect(canMigrateSchema({ mode: "link_read_write", role: "contributor", canWrite: true })).toBe(false);
    expect(canMigrateSchema({ mode: "link_read_write", role: "viewer", canWrite: true })).toBe(false);
    expect(canMigrateSchema({ mode: "link_read_write", canWrite: true })).toBe(false);
    expect(canMigrateSchema({ mode: "owner", canWrite: false })).toBe(false);
  });
});

describe("canAuthorJobs", () => {
  it("owner and writing teammates only; never contributors or links", () => {
    expect(canAuthorJobs({ mode: "owner", canWrite: true })).toBe(true);
    for (const role of [undefined, "viewer", "contributor"]) {
      expect(canAuthorJobs({ mode: "team", canWrite: true, role })).toBe(false);
    }
    for (const role of ["maintainer", "admin"]) {
      expect(canAuthorJobs({ mode: "team", canWrite: true, role })).toBe(true);
    }
    expect(canAuthorJobs({ mode: "team", canWrite: false })).toBe(false);
    for (const mode of ["link_read_write", "public_read", "people"]) expect(canAuthorJobs({ mode, canWrite: true })).toBe(false);
  });
});
