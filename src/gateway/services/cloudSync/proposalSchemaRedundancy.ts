/**
 * A "new" migration the publisher's schema already contains.
 *
 * Copies made before a database's migrations folder was consolidated still
 * hold the old files (0001_init … 0010_access_credentials) while the publisher
 * has one squashed migration (0011_…_prep_tables). Those old files aren't in
 * the publisher's tree or ledger, so a proposal treated them as brand-new
 * migrations; their ALTER TABLE … ADD COLUMN would then hit "duplicate column"
 * on the team's database (PR #23).
 *
 * The publisher's migrations/snapshot.json records the exact schema. A
 * migration whose every statement is already true of that schema adds nothing:
 * it is left out of the proposal (and reported) instead of being sent.
 */

import Database from "better-sqlite3";

import {
  parseAddColumnStatement,
  parseCreateIndexStatement,
  parseCreateTableStatement,
  splitSqlStatements,
} from "../jobs/migrationSqlHelpers.js";

export type SchemaChecker = (sql: string) => boolean;

/** Checker over the publisher's snapshot.json; null when it can't be read. */
export function schemaCheckerFromSnapshot(snapshotJson: string | undefined): SchemaChecker | null {
  if (!snapshotJson) return null;
  let schema: unknown;
  try {
    schema = (JSON.parse(snapshotJson) as { schema?: unknown }).schema;
  } catch {
    return null;
  }
  if (!Array.isArray(schema) || schema.length === 0) return null;
  const db = new Database(":memory:");
  try {
    for (const stmt of schema) {
      if (typeof stmt === "string" && stmt.trim()) db.exec(stmt);
    }
  } catch {
    db.close();
    return null;
  }
  const hasTable = (name: string) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND lower(name)=lower(?)").get(name));
  const hasIndex = (name: string) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND lower(name)=lower(?)").get(name));
  const hasColumn = (table: string, column: string) =>
    (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>).some(
      (c) => c.name.toLowerCase() === column.toLowerCase(),
    );

  return (sql: string) => {
    const statements = splitSqlStatements(sql).filter((s) => s.trim());
    if (statements.length === 0) return false; // empty file: not ours to judge
    for (const s of statements) {
      const add = parseAddColumnStatement(s);
      if (add) {
        if (!hasColumn(add.table, add.column)) return false;
        continue;
      }
      const table = parseCreateTableStatement(s);
      if (table) {
        if (!hasTable(table.table)) return false;
        continue;
      }
      const index = parseCreateIndexStatement(s);
      if (index) {
        if (!hasIndex(index.indexName) && !/\bIF\s+NOT\s+EXISTS\b/i.test(s)) return false;
        continue;
      }
      return false; // anything else (UPDATE, DROP, INSERT…) may still change data
    }
    return true;
  };
}
