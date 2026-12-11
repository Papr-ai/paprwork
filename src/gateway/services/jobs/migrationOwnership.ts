/**
 * Which .sql files in a database's migrations folder belong to that database.
 *
 * The database's own ledger (schema_migrations) is the truth about its
 * history; the folder is only a copy. Folders get files that never ran on
 * their database when two databases share a folder name or a folder is copied
 * (Client Prep's 0001_init…0010 ended up under the Scoring app's prep
 * database, which only ever ran 0011, and were later re-proposed: PR #23).
 *
 * A file belongs when the database ran it, when it is newer than everything
 * the database ran (written, not applied yet), or when it is timestamp-stamped
 * (unique to the database it was created for). An unstamped file older than
 * the database's latest migration that it never ran is someone else's
 * history. An unknown or empty ledger makes no judgement: everything belongs.
 */

import { normalizeMigrationId } from "./migrationIdNormalize.js";

export type AppliedMigrations = ReadonlySet<string> | null;

export function appliedSet(ids: readonly string[] | null | undefined): AppliedMigrations {
  if (!ids || ids.length === 0) return null;
  return new Set(ids.map(normalizeMigrationId).filter(Boolean));
}

/** NNNN_… ids only: a non-numbered ledger id ("init") would sort after every number. */
const NUMBERED_ID = /^\d{4}_/;

function headOf(applied: ReadonlySet<string>): string | null {
  let head: string | null = null;
  for (const id of applied) if (NUMBERED_ID.test(id) && (head === null || id > head)) head = id;
  return head;
}

export function isAppliedMigration(file: string, applied: AppliedMigrations): boolean {
  return Boolean(applied?.has(normalizeMigrationId(file)));
}

/** NNNN_YYYYMMDDHHMMSS_name: created for one database, never shared by name. */
const STAMPED_ID = /^\d{4}_\d{14}_/;

export function migrationBelongs(file: string, applied: AppliedMigrations): boolean {
  if (!applied || applied.size === 0) return true;
  const id = normalizeMigrationId(file);
  const head = headOf(applied);
  if (head === null) return true; // no numbered history to compare against
  // Stamped files may sort before the head (a teammate's parallel migration):
  // they are never another database's history, so they always belong.
  return applied.has(id) || id > head || STAMPED_ID.test(id) || !NUMBERED_ID.test(id);
}

/** .sql files in the folder that never ran on its database and predate its latest migration. */
export function foreignMigrations(files: readonly string[], applied: AppliedMigrations): string[] {
  return files.filter((f) => f.toLowerCase().endsWith(".sql") && !migrationBelongs(f, applied));
}

/** fs.cp filter: skip foreign .sql files under a migrations folder. */
export function migrationCopyFilter(applied: AppliedMigrations): (src: string) => boolean {
  return (src) => {
    const norm = src.replace(/\\/g, "/");
    if (!/\/migrations\/[^/]+\.sql$/i.test(norm)) return true;
    return migrationBelongs(norm.slice(norm.lastIndexOf("/") + 1), applied);
  };
}

/**
 * Trust the ledger for this folder only when it names at least one of the
 * folder's files. A ledger in another naming scheme (legacy integer versions)
 * would otherwise make every file look foreign.
 */
export function ledgerForFolder(applied: AppliedMigrations, files: readonly string[]): AppliedMigrations {
  if (!applied) return null;
  return files.some((f) => f.toLowerCase().endsWith(".sql") && isAppliedMigration(f, applied)) ? applied : null;
}

/** Copy filter for one migrations folder, checked against its database's ledger. */
export async function migrationCopyFilterFor(
  migrationsDir: string,
  appliedIds: readonly string[] | null,
): Promise<(src: string) => boolean> {
  const { promises: fs } = await import("node:fs");
  const files = await fs.readdir(migrationsDir).catch(() => [] as string[]);
  return migrationCopyFilter(ledgerForFolder(appliedSet(appliedIds), files));
}
