/**
 * Data and job tools: read/write an app's database and run its jobs, from Claude.
 *
 * Every call goes through dispatchTunnel, i.e. the Cloud App Host's own /api handlers as the
 * signed-in caller. So the existing checks apply unchanged: per-app access (canRead/canWrite),
 * read-only SQL guard on queries, write-SQL guard on writes, rate limits, row caps, and
 * "this job needs Papr Work desktop" (409 desktop_required) for local-only jobs.
 * Writes and job runs are marked destructive so Claude asks the user before calling them.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { McpCaller } from "./auth.js";
import { dispatchTunnel, TunnelError, type TunnelRequest, type TunnelResponse } from "./apiTunnel.js";

export type Tunnel = (req: TunnelRequest) => Promise<TunnelResponse>;
export type AppRef = { namespaceId: string; slug: string };

export interface DataToolDeps {
  tunnel: Tunnel;
  /** App link/slug/ids → ref; throws TunnelError when it can't. */
  resolve: (input: { url?: string; namespaceId?: string; slug?: string }) => AppRef;
  /** Listed-connector policy: false = this connector doesn't show the app. */
  allowed: (ref: AppRef) => boolean;
  /** Backend actions the app declares (catalog); papr_run_read_action only runs effect=read ones. */
  actionsOf?: (ref: AppRef) => Array<{ name: string; description?: string; effect?: string }> | undefined;
  /** Claude changed this app's data (write, job, write action): open cards refresh. */
  changed?: (ref: AppRef) => void;
}

export function loopbackTunnel(port: number, caller: McpCaller): Tunnel {
  return (req) => dispatchTunnel(port, caller, req);
}

const appInput = {
  url: z.string().url().optional().describe("The app's Papr link: https://<apps host>/{namespaceId}/{slug}"),
  namespaceId: z.string().optional(),
  slug: z.string().optional().describe("App slug from papr_list_apps"),
};
const sqlParams = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional();

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (t: string, extra?: Record<string, unknown>) => ({ isError: true, ...text(t), ...(extra ? { structuredContent: extra } : {}) });

function errorText(out: TunnelResponse): string {
  const b = (out.body ?? {}) as { error?: unknown; message?: unknown; code?: unknown };
  const msg = typeof b.message === "string" ? b.message : typeof b.error === "string" ? b.error : `HTTP ${out.status}`;
  if (b.code === "table_private") return `${msg} From here, read it with papr_db_read (rows the user may see) or one of the app's read actions.`;
  if (out.status === 401 || out.status === 403) return `Papr refused: ${msg}`;
  return msg;
}

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const ident = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
function rowsResult(body: unknown, note = "") {
  const b = (body ?? {}) as { rows?: unknown[] };
  const { rows, truncated } = capRows(Array.isArray(b.rows) ? b.rows : []);
  return {
    ...text(`${rows.length}${truncated ? "+" : ""} rows${note}\n${JSON.stringify(rows).slice(0, 40_000)}`),
    structuredContent: { rows, truncated },
  };
}

/** Cap what goes back to the model; the app keeps the full data. */
export function capRows(rows: unknown[], max = 200): { rows: unknown[]; truncated: boolean } {
  return rows.length > max ? { rows: rows.slice(0, max), truncated: true } : { rows, truncated: false };
}

const seenRuns = new Set<string>();

export function registerDataTools(server: McpServer, deps: DataToolDeps): void {
  const call = async (input: Record<string, unknown>, req: Omit<TunnelRequest, "namespaceId" | "slug">) => {
    let ref: AppRef;
    try {
      ref = deps.resolve(input as { url?: string; namespaceId?: string; slug?: string });
    } catch (e) {
      return { error: fail((e as Error).message) };
    }
    if (!deps.allowed(ref)) return { error: fail("That app isn't available in this connector.") };
    try {
      return { ref, out: await deps.tunnel({ ...ref, ...req }) };
    } catch (e) {
      return { error: fail(e instanceof TunnelError ? e.message : "Papr is unreachable right now.") };
    }
  };

  server.registerTool(
    "papr_db_schema",
    {
      title: "Papr app database schema",
      description: "Tables and columns in a Papr app's database. Call before papr_db_query or papr_db_write.",
      inputSchema: z.object(appInput),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "GET", path: "/api/db/schema" });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out));
      return { ...text(JSON.stringify(r.out.body).slice(0, 20_000)), structuredContent: r.out.body as Record<string, unknown> };
    },
  );

  server.registerTool(
    "papr_db_query",
    {
      title: "Query a Papr app database",
      description: "Run a read-only SQL query (SELECT/WITH) on a Papr app's public tables. Use ? placeholders with params. Returns up to 200 rows. For private tables use papr_db_read.",
      inputSchema: z.object({ ...appInput, sql: z.string().min(1).max(10_000), params: sqlParams, sourceId: z.string().optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "POST", path: "/api/db/query", body: { sql: args.sql, params: args.params ?? [], ...(args.sourceId ? { sourceId: args.sourceId } : {}) } });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out));
      return rowsResult(r.out.body);
    },
  );

  server.registerTool(
    "papr_db_read",
    {
      title: "Read rows the user can see",
      description:
        "Read one table of a Papr app as the signed-in user, private tables included. Returns only the rows the user may see in the app " +
        "(their own, shared with them, or open to their role/team); the app's owner and Admins see every row. " +
        "Pick columns and simple filters; no SQL. Use papr_db_schema for table and column names.",
      inputSchema: z.object({
        ...appInput,
        table: ident,
        columns: z.array(ident).max(50).optional(),
        where: z
          .array(
            z.object({
              column: ident,
              op: z.enum(["=", "!=", "<", "<=", ">", ">=", "like", "in", "is_null", "not_null"]).optional(),
              value: z.union([scalar, z.array(scalar).max(100)]).optional(),
            }),
          )
          .max(10)
          .optional(),
        orderBy: z.object({ column: ident, desc: z.boolean().optional() }).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        sourceId: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const { table, columns, where, orderBy, limit, sourceId } = args;
      const r = await call(args, { method: "POST", path: "/api/db/acl-read", body: { table, columns, where, orderBy, limit, sourceId } });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out));
      const filtered = (r.out.body as { filtered?: boolean } | null)?.filtered;
      return rowsResult(r.out.body, filtered ? " (only rows shared with the user)" : "");
    },
  );

  server.registerTool(
    "papr_run_read_action",
    {
      title: "Run a Papr app read action",
      description:
        "Run one of a Papr app's read-only backend actions (papr_list_apps shows them with effect read) as the signed-in user " +
        "and return its result. The action applies the app's own access rules. Actions that change data run from the app's cards.",
      inputSchema: z.object({
        ...appInput,
        action: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      let ref: AppRef;
      try {
        ref = deps.resolve(args);
      } catch (e) {
        return fail((e as Error).message);
      }
      const declared = deps.actionsOf?.(ref);
      const spec = declared?.find((a) => a.name === args.action);
      if (!spec) {
        const list = declared?.filter((a) => a.effect === "read").map((a) => a.name) ?? [];
        return fail(`${ref.slug} has no read action "${args.action}".${list.length ? ` Its read actions: ${list.join(", ")}.` : ""}`);
      }
      if (spec.effect !== "read") return fail(`"${args.action}" changes data, so it runs from the app's card where the user confirms it.`);
      const params = Object.fromEntries(Object.entries(args.params ?? {}).map(([k, v]) => [k, String(v)]));
      const r = await call(args, { method: "POST", path: `/api/app/backend/${args.action}`, body: { params } });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out));
      return { ...text(JSON.stringify(r.out.body).slice(0, 40_000)), structuredContent: { result: r.out.body as unknown } };
    },
  );

  server.registerTool(
    "papr_db_write",
    {
      title: "Write to a Papr app database",
      description:
        "Run one INSERT/UPDATE/DELETE on a Papr app's database as the user. Changes real data: confirm with the user first. " +
        "Use ? placeholders with params. Schema changes are not allowed.",
      inputSchema: z.object({ ...appInput, sql: z.string().min(1).max(10_000), params: sqlParams, sourceId: z.string().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "POST", path: "/api/db/write", body: { sql: args.sql, params: args.params ?? [], ...(args.sourceId ? { sourceId: args.sourceId } : {}) } });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out));
      const body = (r.out.body ?? {}) as { rowsAffected?: number; changes?: number };
      const n = body.rowsAffected ?? body.changes;
      if (r.ref) deps.changed?.(r.ref);
      return { ...text(`Done${typeof n === "number" ? `: ${n} row(s) changed` : ""}.`), structuredContent: r.out.body as Record<string, unknown> };
    },
  );

  server.registerTool(
    "papr_list_jobs",
    {
      title: "List a Papr app's jobs",
      description: "The jobs behind a Papr app (Python, Node or agent): id, name, status, schedule, and whether it needs Papr Work desktop.",
      inputSchema: z.object(appInput),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "GET", path: "/api/jobs/list" });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out));
      const jobs = ((r.out.body ?? {}) as { jobs?: Array<Record<string, unknown>> }).jobs ?? [];
      const lines = jobs.map((j) => `- ${j.name ?? j.id} (${j.id}): ${j.status ?? "idle"}${j.executionCapability === "local-only" ? " · needs Papr Work desktop" : ""}`);
      return { ...text(lines.join("\n") || "This app has no jobs."), structuredContent: { jobs } };
    },
  );

  server.registerTool(
    "papr_run_job",
    {
      title: "Run a Papr job",
      description:
        "Start one of a Papr app's jobs in Papr Cloud. Runs in the background: check it with papr_job_status. " +
        "May cost credits or act outside Papr: confirm with the user first. Jobs that need Papr Work desktop run on the user's Mac when Papr Work is open there; otherwise this says to open it.",
      inputSchema: z.object({ ...appInput, jobId: z.string().min(1).max(64), params: z.record(z.string(), z.string()).optional().describe("Passed to the job as env vars") }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const r = await call(args, { method: "POST", path: "/api/jobs/run", body: { jobId: args.jobId, ...(args.params ? { params: args.params } : {}) } });
      if (r.error) return r.error;
      const body = (r.out.body ?? {}) as Record<string, unknown>;
      if (r.out.status === 409 && body.error === "desktop_required") {
        return { ...text(`${body.message} Get it at ${body.downloadUrl ?? "https://papr.ai/download"}`), structuredContent: body };
      }
      if (r.out.status >= 400) return fail(errorText(r.out));
      if (r.ref) deps.changed?.(r.ref);
      if (body.status === "queued_on_desktop") {
        return { ...text(`${String(body.lastOutput ?? "It's running in Papr Work on the user's Mac.")} Check it with papr_job_status.`), structuredContent: body };
      }
      return { ...text(`Started ${args.jobId}. Check it with papr_job_status.`), structuredContent: body };
    },
  );

  server.registerTool(
    "papr_job_status",
    {
      title: "Papr job status",
      description: "Status, last error and recent output of a Papr job run.",
      inputSchema: z.object({ ...appInput, jobId: z.string().min(1).max(64) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(args.jobId)) return fail("Invalid job id.");
      const r = await call(args, { method: "GET", path: `/api/jobs/status/${args.jobId}` });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out));
      const j = (r.out.body ?? {}) as Record<string, unknown>;
      const output = String(j.lastOutput ?? j.stdout ?? "").slice(-4_000);
      // A finished run has usually written new rows: let open cards catch up.
      // Once per finished run, so Claude polling the status doesn't keep reloading cards.
      const runKey = `${r.ref?.namespaceId}/${r.ref?.slug}/${args.jobId}@${String(j.lastRunAt ?? j.finishedAt ?? j.completedAt ?? j.updatedAt ?? "")}`;
      if (r.ref && (j.status === "completed" || j.status === "failed") && !seenRuns.has(runKey)) {
        if (seenRuns.size > 2_000) seenRuns.clear();
        seenRuns.add(runKey);
        deps.changed?.(r.ref);
      }
      return {
        ...text(`${j.name ?? args.jobId}: ${j.status ?? "unknown"}${j.error ? `\nError: ${j.error}` : ""}${output ? `\nOutput:\n${output}` : ""}`),
        structuredContent: j,
      };
    },
  );
}
