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

/**
 * Who may change a database's schema: the publisher, their workspace team, or a signed-in person
 * the app is shared with as contributor or above (role is server-resolved). An anonymous share link
 * has no role, so it never can, even with write access.
 */
/**
 * Who may change a database's schema from the host: the same people who may
 * change its jobs (owner, writing teammate). It becomes a migration file on main,
 * so contributors and links propose instead (their migrations run on Accept).
 */
export function canMigrateSchema(access: { mode: string; role?: string; canWrite: boolean }): boolean {
  return canAuthorJobs(access);
}

/** Who may read a job's code or create / change jobs: owner, or a workspace teammate with write. Never contributors or links (jobs run with the publisher's keys). */
export function canAuthorJobs(access: { mode: string; canWrite: boolean }): boolean {
  return access.canWrite && (access.mode === "owner" || access.mode === "team");
}
