/**
 * Row-level reads of private tables for signed-in callers — the same rule
 * backend actions apply with `acl_read_filter()` (backendDbHelper.py):
 *
 *   _acl IS NULL                      legacy / public row
 *   _acl."*".read = 1                 shared with everyone
 *   _acl.<principal>.read = 1         caller's id, role:viewer..role:<their role>, team
 *
 * The caller never sends SQL: table, columns and filters are checked against the
 * schema and the statement is built here, so joins/subqueries can't route around
 * the filter. Used by Claude/ChatGPT (papr_db_read) so a viewer sees in Claude
 * exactly the rows they'd see in the app on the web.
 */
import { APP_ROLES, normalizeAppRole } from "./miniAppAccess.js";

export const ACL_COLUMN = "_acl";
export const ACL_READ_MAX_LIMIT = 500;

export type AclReadOp = "=" | "!=" | "<" | "<=" | ">" | ">=" | "like" | "in" | "is_null" | "not_null";
type Scalar = string | number | boolean | null;

export interface AclReadRequest {
  table: string;
  columns?: string[];
  where?: Array<{ column: string; op?: AclReadOp; value?: Scalar | Scalar[] }>;
  orderBy?: { column: string; desc?: boolean };
  limit?: number;
}

export interface AclCaller {
  userId?: string;
  role?: string;
  teamMember?: boolean;
  /** Publisher or app Admin: every row (desktop parity, where Pen reads the file directly). */
  fullAccess?: boolean;
}

const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const OPS = new Set<AclReadOp>(["=", "!=", "<", "<=", ">", ">=", "like", "in", "is_null", "not_null"]);

export class AclReadError extends Error {
  constructor(message: string, readonly status = 400, readonly code = "bad_request") {
    super(message);
  }
}

/** Every `_acl` key that admits the caller (mirrors caller_principals()). */
export function aclPrincipals(caller: AclCaller): string[] {
  const uid = caller.userId?.trim();
  if (!uid || !USER_ID_RE.test(uid)) return [];
  const out = [uid];
  const role = normalizeAppRole(caller.role);
  if (role) out.push(...APP_ROLES.slice(0, APP_ROLES.indexOf(role) + 1).map((r) => `role:${r}`));
  if (caller.teamMember) out.push("team");
  return out;
}

const q = (ident: string): string => `"${ident}"`;

/**
 * Build the filtered SELECT. `tableColumns` = the table's real columns (from the
 * owner schema), so every identifier is known before it reaches SQL.
 */
export function buildAclReadSql(
  req: AclReadRequest,
  tableColumns: readonly string[],
  caller: AclCaller,
): { sql: string; args: Scalar[]; filtered: boolean } {
  const known = new Map(tableColumns.map((c) => [c.toLowerCase(), c]));
  const col = (name: string): string => {
    const real = IDENT_RE.test(name) ? known.get(name.toLowerCase()) : undefined;
    if (!real) throw new AclReadError(`Unknown column "${name}" on ${req.table}.`);
    // The sharing list names other people: never selectable, filterable or sortable.
    if (real.toLowerCase() === ACL_COLUMN) throw new AclReadError(`"${ACL_COLUMN}" holds who each row is shared with and can't be read here.`, 403, "acl_column");
    return real;
  };
  const hasAcl = known.has(ACL_COLUMN);
  if (!hasAcl && !caller.fullAccess) {
    throw new AclReadError(
      `${req.table} is private and has no per-row sharing (_acl), so only the app's owner and Admins can read it here. ` +
        "Use one of the app's read actions instead.",
      403,
      "table_private",
    );
  }

  const select = req.columns?.length
    ? req.columns.map((c) => q(col(c))).join(", ")
    : tableColumns.filter((c) => c.toLowerCase() !== ACL_COLUMN).map(q).join(", ");
  const where: string[] = [];
  const args: Scalar[] = [];

  for (const w of req.where ?? []) {
    const op = (w.op ?? "=") as AclReadOp;
    if (!OPS.has(op)) throw new AclReadError(`Unsupported operator "${String(w.op)}".`);
    const c = q(col(w.column));
    if (op === "is_null" || op === "not_null") {
      where.push(`${c} IS ${op === "not_null" ? "NOT " : ""}NULL`);
    } else if (op === "in") {
      const list = Array.isArray(w.value) ? w.value : [];
      if (!list.length || list.length > 100) throw new AclReadError(`"in" needs 1–100 values for ${w.column}.`);
      where.push(`${c} IN (${list.map(() => "?").join(", ")})`);
      args.push(...list);
    } else {
      if (Array.isArray(w.value)) throw new AclReadError(`"${op}" takes one value for ${w.column}.`);
      where.push(`${c} ${op === "like" ? "LIKE" : op} ?`);
      args.push(w.value ?? null);
    }
  }

  const filtered = hasAcl && !caller.fullAccess;
  if (filtered) {
    const parts = [`${q(ACL_COLUMN)} IS NULL`, `json_extract(${q(ACL_COLUMN)}, '$."*".read') = 1`];
    for (const p of aclPrincipals(caller)) {
      parts.push(`json_extract(${q(ACL_COLUMN)}, ?) = 1`);
      args.push(`$."${p}".read`);
    }
    where.push(`(${parts.join(" OR ")})`);
  }

  const order = req.orderBy ? ` ORDER BY ${q(col(req.orderBy.column))}${req.orderBy.desc ? " DESC" : ""}` : "";
  const limit = Math.min(Math.max(Math.trunc(req.limit ?? 100), 1), ACL_READ_MAX_LIMIT);
  const sql = `SELECT ${select} FROM ${q(req.table)}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}${order} LIMIT ${limit}`;
  return { sql, args, filtered };
}

export function assertTableName(name: unknown): string {
  if (typeof name !== "string" || !IDENT_RE.test(name)) throw new AclReadError("table must be a plain table name.");
  if (/^(sqlite_|_papr_|__papr|turso_|libsql_|_litestream)/i.test(name)) {
    throw new AclReadError(`Table "${name}" is internal.`, 403, "table_internal");
  }
  return name;
}
