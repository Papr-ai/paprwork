import { describe, expect, it } from "vitest";
import { assertMigrateSql, canMigrateSchema, canPublishJobs, canReadJobCode, canRunJobs } from "./sqlValidation.js";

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
  it("publishers apply; contributors propose; viewers and links never", () => {
    expect(canMigrateSchema({ mode: "owner", canWrite: true })).toBe(true);
    // Workspace teammates keep the access they had before #1642 unless given a narrower role.
    for (const role of [undefined, "maintainer", "admin"]) {
      expect(canMigrateSchema({ mode: "team", canWrite: true, role })).toBe(true);
    }
    for (const role of ["viewer", "contributor"]) {
      expect(canMigrateSchema({ mode: "team", canWrite: true, role })).toBe(false);
    }
    expect(canMigrateSchema({ mode: "team", canWrite: false })).toBe(false);
    for (const role of [undefined, "viewer", "contributor", "maintainer"]) {
      expect(canMigrateSchema({ mode: "link_read_write", role, canWrite: true })).toBe(false);
    }
    expect(canMigrateSchema({ mode: "owner", canWrite: false })).toBe(false);
  });
});

describe("job roles: viewers run, contributors propose, maintainers publish", () => {
  it("anyone with write runs jobs, including viewers and share links", () => {
    for (const [mode, role] of [["owner"], ["team", "viewer"], ["people", "viewer"], ["link_read_write"]] as const) {
      expect(canRunJobs({ mode, role, canWrite: true })).toBe(true);
    }
    expect(canRunJobs({ mode: "public_read", canWrite: false })).toBe(false);
  });

  it("contributors read job code to propose changes but cannot publish", () => {
    for (const mode of ["team", "people"]) {
      expect(canReadJobCode({ mode, role: "contributor", canWrite: true })).toBe(true);
      expect(canPublishJobs({ mode, role: "contributor", canWrite: true })).toBe(false);
    }
  });

  it("owner, team and team maintainers/admins publish", () => {
    expect(canPublishJobs({ mode: "owner", canWrite: true })).toBe(true);
    for (const role of [undefined, "maintainer", "admin"]) {
      expect(canPublishJobs({ mode: "team", role, canWrite: true })).toBe(true);
    }
  });

  it("viewers and anonymous links neither read job code nor publish", () => {
    for (const [mode, role] of [["team", "viewer"], ["people", "viewer"], ["link_read_write", undefined], ["link_read_write", "contributor"], ["public_read", undefined]] as const) {
      expect(canReadJobCode({ mode, role, canWrite: true })).toBe(false);
      expect(canPublishJobs({ mode, role, canWrite: true })).toBe(false);
    }
  });

  it("no write access, no authoring", () => {
    expect(canReadJobCode({ mode: "team", role: "contributor", canWrite: false })).toBe(false);
    expect(canPublishJobs({ mode: "team", canWrite: false })).toBe(false);
  });
});
