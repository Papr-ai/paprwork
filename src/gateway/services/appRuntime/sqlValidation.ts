/**
 * SQL statement guards for mini-app /api/db/* routes.
 * Shared by desktop gateway and cloud app host.
 *
 * Statement *kind* is only half of it: a well-formed INSERT or CREATE aimed at the sync
 * engine's private tables aborts the native sync worker. See `engineOwnedTables.ts`.
 */

import { assertNoEngineOwnedTableWrite } from "./engineOwnedTables.js";

export function assertReadOnlySql(sql: string): void {
  const trimmed = sql.trim().toLowerCase();
  if (!trimmed.startsWith("select") && !trimmed.startsWith("with")) {
    throw Object.assign(
      new Error("Only SELECT (and WITH ... SELECT) queries are allowed"),
      { status: 403 },
    );
  }
}

export function assertWriteSql(sql: string): void {
  const trimmed = sql.trim().toLowerCase();
  const isWrite =
    trimmed.startsWith("insert") ||
    trimmed.startsWith("update") ||
    trimmed.startsWith("delete") ||
    trimmed.startsWith("replace") ||
    trimmed.startsWith("upsert");

  if (!isWrite) {
    throw Object.assign(
      new Error(
        "Only INSERT, UPDATE, DELETE, REPLACE, and UPSERT are allowed on /api/db/write. Use /api/db/query for SELECT.",
      ),
      { status: 403 },
    );
  }

  assertNoEngineOwnedTableWrite(sql);
}

export function assertExecSql(sql: string): void {
  const trimmed = sql.trim().toLowerCase();
  if (!trimmed.startsWith("create table if not exists")) {
    throw Object.assign(
      new Error("Only CREATE TABLE IF NOT EXISTS is allowed on /api/db/exec."),
      { status: 403 },
    );
  }

  assertNoEngineOwnedTableWrite(sql);
}

/**
 * Additive schema changes for /api/db/migrate (MCP papr_db_migrate): one statement,
 * CREATE TABLE / CREATE [UNIQUE] INDEX / ALTER TABLE … ADD COLUMN. Nothing that drops,
 * renames or rewrites data, so a migration can never lose rows.
 */
export function assertMigrateSql(sql: string): void {
  const body = sql.trim().replace(/;\s*$/, "");
  const reject = (msg: string): never => {
    throw Object.assign(new Error(msg), { status: 403, code: "migration_not_additive" });
  };
  if (!body) reject("sql is required");
  // One statement only: no `;` outside quotes.
  const unquoted = body.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g, "");
  if (unquoted.includes(";")) reject("One statement per migration.");
  if (/--|\/\*/.test(unquoted)) reject("Comments aren't allowed in a migration.");
  const s = unquoted.toLowerCase().replace(/\s+/g, " ");
  const ok =
    /^create table (if not exists )?[^ ]/.test(s) ||
    /^create (unique )?index (if not exists )?[^ ]/.test(s) ||
    /^alter table [^ ]+ add (column )?[^ ]/.test(s);
  if (!ok) {
    reject("Only additive changes: CREATE TABLE, CREATE [UNIQUE] INDEX, or ALTER TABLE … ADD COLUMN.");
  }
  if (/^create table [^(]* as select/.test(s) || /\bas select\b/.test(s)) reject("CREATE TABLE … AS SELECT isn't allowed.");
  assertNoEngineOwnedTableWrite(sql);
}

type JobAccess = { mode: string; role?: string; canWrite: boolean };

const PUBLISH_ROLES = new Set(["maintainer", "admin"]);
const PROPOSE_ROLES = new Set(["contributor", "maintainer", "admin"]);
/** Signed-in people resolved by the server. Share links never author, whatever role they carry. */
const SIGNED_IN_MODES = new Set(["owner", "team", "people"]);

/**
 * Role model:
 *   viewer       uses the app, including running jobs (owner's or visitor's keys, as the owner set up)
 *   contributor  reads job code, edits jobs and migrations locally and proposes them
 *   maintainer / admin  publishes: saves jobs and runs migrations on main
 * A workspace teammate with no narrower app role keeps the publish access they have today.
 */
export function canRunJobs(access: JobAccess): boolean {
  return access.canWrite;
}

/** Change main directly: save a job or apply a migration from the host. */
export function canPublishJobs(access: JobAccess): boolean {
  if (!access.canWrite) return false;
  if (access.mode === "owner") return true;
  // Named people (mode "people") don't publish from the host yet, as before #1642; they propose.
  return access.mode === "team" && (access.role === undefined || PUBLISH_ROLES.has(access.role));
}

/** Read a job's code so it can be changed locally and proposed. */
export function canReadJobCode(access: JobAccess): boolean {
  if (!access.canWrite) return false;
  if (canPublishJobs(access)) return true;
  return SIGNED_IN_MODES.has(access.mode) && access.role !== undefined && PROPOSE_ROLES.has(access.role);
}

/** Schema changes land on main like job code: publishers apply them, contributors propose them. */
export function canMigrateSchema(access: JobAccess): boolean {
  return canPublishJobs(access);
}
