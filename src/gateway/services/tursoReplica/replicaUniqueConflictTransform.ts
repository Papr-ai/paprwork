/**
 * Keeps one clashing row from blocking a replica's sync.
 *
 * Two desktops can add "the same" row under different primary keys (each counts its own
 * AUTOINCREMENT ids). When the table also has a UNIQUE rule on other columns, replaying the
 * local insert after a pull fails ("failed to replay local change after remote apply:
 * UNIQUE constraint failed"), and every later change queues behind it for good.
 *
 * The engine calls `transform` for each local change before it is replayed or pushed. For
 * inserts into tables with such a rule we rewrite the insert so that it is skipped when
 * ANOTHER row (different primary key) already holds the same unique values; otherwise it
 * behaves as before (same primary key: the later write wins). Skipped rows are reported by
 * the worker, never dropped silently.
 *
 * Not handled here (by design): two devices adding different rows under the same counting id.
 * The replay overwrites one of them. Re-keying it is unsafe (later edits still target the old
 * id, and tables that use explicit integer ids rely on "same id = same row"), so the fix for
 * that is text/random ids in the app's schema; see agent-docs APP_AND_JOBS_GUIDE.
 */

export interface UniqueRule {
  columns: string[];
  /** WHERE clause of a partial unique index, or null. */
  where: string | null;
}

export interface TablePlan {
  pk: string[];
  unique: UniqueRule[];
}

/** Tables whose inserts get the rewrite: an explicit primary key plus another UNIQUE rule. */
export type ConflictPlan = Map<string, TablePlan>;

export interface SchemaRow {
  table: string;
  pk: string[];
  unique: UniqueRule[];
}

const SKIP_PREFIXES = ["sqlite_", "_papr", "__turso"];

export function buildConflictPlan(rows: SchemaRow[]): ConflictPlan {
  const plan: ConflictPlan = new Map();
  for (const row of rows) {
    if (row.pk.length === 0 || row.unique.length === 0) continue;
    if (SKIP_PREFIXES.some((p) => row.table.startsWith(p))) continue;
    plan.set(row.table, { pk: row.pk, unique: row.unique });
  }
  return plan;
}

/** WHERE clause of `CREATE UNIQUE INDEX ... ON t(cols) WHERE <pred>`, or null if none / unparseable. */
export function partialWhere(indexSql: string | null | undefined): string | null {
  const m = /\)\s+WHERE\s+([\s\S]+?)\s*;?\s*$/i.exec(indexSql ?? "");
  return m ? m[1] : null;
}

const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

export interface RowMutationLike {
  changeType: string;
  tableName: string;
  after?: Record<string, unknown>;
}

export interface RewriteCandidate {
  table: string;
  after: Record<string, unknown>;
}

/**
 * INSERT ... SELECT <values> WHERE NOT EXISTS (another row holds these unique values)
 *        ON CONFLICT(<pk>) DO UPDATE SET <non-pk>   -- same pk: unchanged "later wins"
 * Unique columns compare with `=`, so NULLs never clash (same as SQLite's UNIQUE).
 */
export function upsertOrSkipStatement(
  table: string,
  plan: TablePlan,
  after: Record<string, unknown>,
): { sql: string; values: unknown[] } | null {
  const cols = Object.keys(after);
  const rules = plan.unique.filter((u) => u.columns.every((c) => cols.includes(c)));
  if (rules.length === 0) return null;
  const values: unknown[] = cols.map((c) => after[c]);
  const clashes = rules.map((rule) => {
    const parts = [`NOT (${plan.pk.map((p) => `${ident(p)} IS ?`).join(" AND ")})`];
    values.push(...plan.pk.map((p) => after[p]));
    for (const c of rule.columns) {
      parts.push(`${ident(c)} = ?`);
      values.push(after[c]);
    }
    if (rule.where) {
      // Both rows must match the partial index for a clash: the existing row here, the new row below.
      parts.push(`(${rule.where})`);
      parts.push(`EXISTS (SELECT 1 FROM (SELECT ${cols.map((c) => `? AS ${ident(c)}`).join(", ")}) WHERE ${rule.where})`);
      values.push(...cols.map((c) => after[c]));
    }
    return `(${parts.join(" AND ")})`;
  });
  const nonPk = cols.filter((c) => !plan.pk.includes(c));
  const update = nonPk.length
    ? `DO UPDATE SET ${nonPk.map((c) => `${ident(c)}=excluded.${ident(c)}`).join(", ")}`
    : "DO NOTHING";
  return {
    sql:
      `INSERT INTO ${ident(table)} (${cols.map(ident).join(", ")}) ` +
      `SELECT ${cols.map(() => "?").join(", ")} ` +
      `WHERE NOT EXISTS (SELECT 1 FROM ${ident(table)} WHERE ${clashes.join(" OR ")}) ` +
      `ON CONFLICT(${plan.pk.map(ident).join(", ")}) ${update}`,
    values,
  };
}

/**
 * Engine transform. `plan()` is read on every call so schema refreshes apply to an open handle.
 * Returns null (engine default) for everything except inserts into planned tables.
 */
export function makeConflictTransform(
  plan: () => ConflictPlan,
  onRewrite: (candidate: RewriteCandidate) => void,
) {
  return (m: RowMutationLike) => {
    if (m.changeType !== "insert" || !m.after) return null;
    const table = plan().get(m.tableName);
    if (!table || !table.pk.every((c) => c in m.after!)) return null;
    const stmt = upsertOrSkipStatement(m.tableName, table, m.after);
    if (!stmt) return null;
    onRewrite({ table: m.tableName, after: m.after });
    return { operation: "rewrite" as const, stmt };
  };
}

/** Query that finds the row a rewritten insert should have produced (all its values match). */
export function landedQuery(candidate: RewriteCandidate): { sql: string; values: unknown[] } {
  const cols = Object.keys(candidate.after);
  return {
    sql: `SELECT 1 FROM ${ident(candidate.table)} WHERE ${cols.map((c) => `${ident(c)} IS ?`).join(" AND ")} LIMIT 1`,
    values: cols.map((c) => candidate.after[c]),
  };
}

const lit = (t: string) => `'${t.replace(/'/g, "''")}'`;

export const SCHEMA_SQL = {
  tables: "SELECT name FROM sqlite_master WHERE type='table'",
  pk: (t: string) => `SELECT name FROM pragma_table_info(${lit(t)}) WHERE pk > 0 ORDER BY pk`,
  /** Unique indexes other than the primary key, with their SQL (for the partial WHERE). */
  uniqueIndexes: (t: string) =>
    `SELECT l.name, l.partial, m.sql FROM pragma_index_list(${lit(t)}) l ` +
    `LEFT JOIN sqlite_master m ON m.type='index' AND m.name=l.name WHERE l."unique"=1 AND l.origin != 'pk'`,
  indexColumns: (index: string) => `SELECT name FROM pragma_index_info(${lit(index)}) ORDER BY seqno`,
};

type AllFn = (sql: string) => Promise<Record<string, unknown>[]>;

/** Read the schema the plan needs. Unparseable partial indexes are left out (engine default). */
export async function readSchema(all: AllFn): Promise<SchemaRow[]> {
  const out: SchemaRow[] = [];
  for (const t of await all(SCHEMA_SQL.tables)) {
    const table = String(t.name);
    if (SKIP_PREFIXES.some((p) => table.startsWith(p))) continue;
    const pk = (await all(SCHEMA_SQL.pk(table))).map((r) => String(r.name));
    const unique: UniqueRule[] = [];
    for (const idx of await all(SCHEMA_SQL.uniqueIndexes(table))) {
      const columns = (await all(SCHEMA_SQL.indexColumns(String(idx.name)))).map((r) => String(r.name));
      if (columns.length === 0 || columns.some((c) => c === "null" || c === "")) continue; // expression index
      const where = Number(idx.partial) === 1 ? partialWhere(idx.sql as string) : null;
      if (Number(idx.partial) === 1 && !where) continue;
      unique.push({ columns, where });
    }
    out.push({ table, pk, unique });
  }
  return out;
}
