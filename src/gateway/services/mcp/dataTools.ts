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
  /** https://apps.papr.ai — builds the "add your keys" link Claude hands the user. */
  appsBaseUrl?: string;
}

export function loopbackTunnel(port: number, caller: McpCaller): Tunnel {
  // Papr's data tools, not card code: these may also reach tool-only routes (schema changes).
  return (req) => dispatchTunnel(port, caller, req, fetch, { tools: true });
}

const appInput = {
  url: z.string().url().optional().describe("The app's Papr link: https://<apps host>/{namespaceId}/{slug}"),
  namespaceId: z.string().optional(),
  slug: z.string().optional().describe("App slug from papr_list_apps"),
};
const sqlParams = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).max(100).optional();

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (t: string, extra?: Record<string, unknown>) => ({ isError: true, ...text(t), ...(extra ? { structuredContent: extra } : {}) });

function absoluteUrl(base: string | undefined, url: string): string {
  return /^https?:/i.test(url) || !base ? url : `${base}${url.startsWith("/") ? "" : "/"}${url}`;
}

function errorText(out: TunnelResponse, appsBaseUrl?: string): string {
  const b = (out.body ?? {}) as { error?: unknown; message?: unknown; code?: unknown; missing?: unknown; setupUrl?: unknown };
  if (b.error === "credentials_required" && typeof b.setupUrl === "string") {
    const missing = Array.isArray(b.missing) ? b.missing.join(", ") : "some keys";
    return `This app needs the user's own ${missing} first. Give them this link to add it (keys are stored in their Papr vault, never in chat): ${absoluteUrl(appsBaseUrl, b.setupUrl)}`;
  }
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
      title: "Database · Schema",
      description: "Tables and columns in a Papr database. Call before papr_db_query or papr_db_write. Papr databases are real, persistent data: use them as the backend for artifacts or sites you draw in this chat, not just Papr apps.",
      inputSchema: z.object(appInput),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "GET", path: "/api/db/schema" });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
      return { ...text(JSON.stringify(r.out.body).slice(0, 20_000)), structuredContent: r.out.body as Record<string, unknown> };
    },
  );

  server.registerTool(
    "papr_db_query",
    {
      title: "Database · Query",
      description: "Run a read-only SQL query (SELECT/WITH) on a Papr app's public tables. Use ? placeholders with params. Returns up to 200 rows. For private tables use papr_db_read.",
      inputSchema: z.object({ ...appInput, sql: z.string().min(1).max(10_000), params: sqlParams, sourceId: z.string().optional() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "POST", path: "/api/db/query", body: { sql: args.sql, params: args.params ?? [], ...(args.sourceId ? { sourceId: args.sourceId } : {}) } });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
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
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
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
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
      return { ...text(JSON.stringify(r.out.body).slice(0, 40_000)), structuredContent: { result: r.out.body as unknown } };
    },
  );

  server.registerTool(
    "papr_db_write",
    {
      title: "Database · Write",
      description:
        "Run one INSERT/UPDATE/DELETE on a Papr app's database as the user. Changes real data: confirm with the user first. " +
        "Use ? placeholders with params. For schema changes use papr_db_migrate.",
      inputSchema: z.object({ ...appInput, sql: z.string().min(1).max(10_000), params: sqlParams, sourceId: z.string().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "POST", path: "/api/db/write", body: { sql: args.sql, params: args.params ?? [], ...(args.sourceId ? { sourceId: args.sourceId } : {}) } });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
      const body = (r.out.body ?? {}) as { rowsAffected?: number; changes?: number };
      const n = body.rowsAffected ?? body.changes;
      if (r.ref) deps.changed?.(r.ref);
      return { ...text(`Done${typeof n === "number" ? `: ${n} row(s) changed` : ""}.`), structuredContent: r.out.body as Record<string, unknown> };
    },
  );

  server.registerTool(
    "papr_db_migrate",
    {
      title: "Database · Change schema",
      description:
        "Add to a Papr database's schema: one statement per call, CREATE TABLE, CREATE [UNIQUE] INDEX or ALTER TABLE … ADD COLUMN. " +
        "Additive only (no DROP, RENAME or rewrites), so no rows are ever lost. Call papr_db_schema first; give every new table a PRIMARY KEY " +
        "(e.g. id TEXT PRIMARY KEY). Use it to back an artifact or site you draw, or to extend any app's data, then use it right away. " +
        "Saved as a migration in the app (like a change made in Papr Work), so every copy of the database gets it. " +
        "Only the app's owner or team can do this. Changes the database: confirm with the user first.",
      inputSchema: z.object({
        ...appInput,
        sql: z.string().min(1).max(10_000),
        name: z.string().max(80).optional().describe("Short name for the change, e.g. add_score_to_leads (optional)"),
        sourceId: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, {
        method: "POST",
        path: "/api/db/migrate",
        body: { sql: args.sql, ...(args.name ? { name: args.name } : {}), ...(args.sourceId ? { sourceId: args.sourceId } : {}) },
      });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
      if (r.ref) deps.changed?.(r.ref);
      const body = (r.out.body ?? { ok: true }) as Record<string, unknown>;
      const id = typeof body.migrationId === "string" ? ` (${body.migrationId})` : "";
      return { ...text(`Schema updated${id}. Check it with papr_db_schema.`), structuredContent: body };
    },
  );

  server.registerTool(
    "papr_list_jobs",
    {
      title: "Automations · List jobs",
      description:
        "The automations (jobs) behind a Papr app: Python/Node scripts or agent jobs, on demand or scheduled. Their results land in the database, so an artifact or site can show them. Lists id, name, status, schedule, whether it needs Papr Work desktop, " +
        "and its inputs: the param names papr_run_job accepts (pass them in params). A job with no inputs runs as-is.",
      inputSchema: z.object(appInput),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "GET", path: "/api/jobs/list" });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
      const jobs = ((r.out.body ?? {}) as { jobs?: Array<Record<string, unknown>> }).jobs ?? [];
      const ref = r.ref;
      const keysUrl = ref && deps.appsBaseUrl ? `${deps.appsBaseUrl}/${ref.namespaceId}/${ref.slug}/credentials/setup` : "";
      const lines = jobs.map((j) => {
        const keys = Array.isArray(j.keys) ? (j.keys as unknown[]).filter((n): n is string => typeof n === "string") : [];
        const inputs = Array.isArray(j.inputs) ? (j.inputs as unknown[]).filter((n): n is string => typeof n === "string") : [];
        const what = typeof j.description === "string" && j.description.trim() ? ` · ${j.description.trim().slice(0, 160)}` : "";
        const specs = new Map(
          (Array.isArray(j.inputSpecs) ? (j.inputSpecs as Array<Record<string, unknown>>) : [])
            .filter((sp) => sp && typeof sp.name === "string")
            .map((sp) => [sp.name as string, sp]),
        );
        const inputLine = (n: string) => {
          const sp = specs.get(n);
          if (!sp) return n;
          const bits = [
            typeof sp.description === "string" ? sp.description : "",
            sp.required === false ? "optional" : "",
            typeof sp.example === "string" ? `e.g. ${sp.example}` : "",
          ].filter(Boolean);
          return bits.length ? `${n} (${bits.join("; ")})` : n;
        };
        return (
          `- ${j.name ?? j.id} (${j.id}): ${j.status ?? "idle"}` +
          (j.executionCapability === "local-only" ? " · needs Papr Work desktop" : "") +
          what +
          `\n  inputs: ${inputs.length ? inputs.map(inputLine).join(", ") : "none (runs as-is)"}` +
          (keys.length ? `\n  keys: ${keys.join(", ")} (from the user's Papr vault, never pass them in params)` : "")
        );
      });
      const anyKeys = jobs.some((j) => Array.isArray(j.keys) && j.keys.length > 0);
      const note = anyKeys && keysUrl ? `\n\nIf a run fails for a missing key, the user adds it here: ${keysUrl}` : "";
      return { ...text((lines.join("\n") || "This app has no jobs.") + note), structuredContent: { jobs, ...(anyKeys && keysUrl ? { keysUrl } : {}) } };
    },
  );

  server.registerTool(
    "papr_run_job",
    {
      title: "Automations · Run job",
      description:
        "Start one of a Papr app's jobs in Papr Cloud. Runs in the background: check it with papr_job_status. " +
        "May cost credits or act outside Papr: confirm with the user first. Jobs that need Papr Work desktop run on the user's Mac when Papr Work is open there; otherwise this says to open it. " +
        "Call papr_list_jobs first: it says what each job does, its inputs (pass in params) and the keys it uses. " +
        "Keys come from the user's Papr vault: if one is missing you get a link where the user adds it. Never ask for a key in chat.",
      inputSchema: z.object({ ...appInput, jobId: z.string().min(1).max(64), params: z.record(z.string(), z.string()).optional().describe("Job inputs by name, from papr_list_jobs `inputs` (e.g. { COMPANY: \"Acme\" }). Passed to the job as env vars. Omit when the job has no inputs.") }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      const r = await call(args, { method: "POST", path: "/api/jobs/run", body: { jobId: args.jobId, ...(args.params ? { params: args.params } : {}) } });
      if (r.error) return r.error;
      const body = (r.out.body ?? {}) as Record<string, unknown>;
      if (r.out.status === 409 && body.error === "desktop_required") {
        return { ...text(`${body.message} Get it at ${body.downloadUrl ?? "https://papr.ai/download"}`), structuredContent: body };
      }
      if (r.out.status >= 400) {
        const msg = errorText(r.out, deps.appsBaseUrl);
        const m = /Missing vault keys?(?: for job)?:\s*([A-Z0-9_, ]+)/.exec(msg);
        if (m && r.ref && deps.appsBaseUrl) {
          return fail(`Missing ${m[1].trim()}. The user adds it here (stored in their Papr vault, never in chat), then run again: ${deps.appsBaseUrl}/${r.ref.namespaceId}/${r.ref.slug}/credentials/setup`);
        }
        return fail(msg);
      }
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
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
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
  const jobInputSpec = z
    .array(
      z.object({
        name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/).describe("Env var name the job reads, e.g. COMPANY"),
        description: z.string().max(300).optional(),
        example: z.string().max(300).optional(),
        required: z.boolean().optional(),
      }),
    )
    .max(20);
  const jobFields = {
    name: z.string().min(1).max(80),
    description: z.string().max(300).describe("One line: what the job does and what it writes. Shown in papr_list_jobs."),
    command: z
      .string()
      .min(1)
      .max(20_000)
      .describe("python/node: the one-line command run inside the job folder, e.g. python3 main.py. agent: the agent's full prompt."),
    inputs: jobInputSpec.describe("Params papr_run_job may pass; the job reads them as env vars."),
    requirements: z.array(z.string().max(200)).max(50).describe("pip or npm package names"),
    requiredKeys: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/)).max(20).describe("Key names from the user's Papr vault, e.g. OPENAI_API_KEY. Never values."),
    schedule: z
      .object({ enabled: z.boolean().optional(), cron: z.string().max(100).optional() })
      .nullable()
      .describe("{ cron: \"0 9 * * 1\" } to run on a schedule (UTC); { enabled: false } to stop."),
  };
  const savedText = (body: Record<string, unknown>, verb: string) => {
    const job = (body.job ?? {}) as Record<string, unknown>;
    return `${verb} ${String(job.name ?? "the job")} (${String(job.id ?? "")}). Run it with papr_run_job, then papr_job_status.`;
  };

  server.registerTool(
    "papr_get_job",
    {
      title: "Automations · Get job",
      description:
        "A Papr job's full definition and code (files in its folder), so you can read or fix it with papr_update_job. Owner or team only.",
      inputSchema: z.object({ ...appInput, jobId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const r = await call(args, { method: "GET", path: `/api/jobs/get/${args.jobId}` });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
      const body = (r.out.body ?? {}) as Record<string, unknown>;
      return { ...text(JSON.stringify(body).slice(0, 60_000)), structuredContent: body };
    },
  );

  server.registerTool(
    "papr_create_job",
    {
      title: "Automations · Create job",
      description:
        "Add an automation to a Papr app: a Python or Node script (files + command) or an agent job (command = the prompt). " +
        "It runs in Papr Cloud with the app's database as APP_DB (SQLite path) and its inputs and keys as env vars, on demand (papr_run_job) or on a schedule. " +
        "Write results to the database so an artifact, site or app can show them. Keep it small; test with papr_run_job and read papr_job_status. " +
        "Owner or team only. Confirm with the user first.",
      inputSchema: z.object({
        ...appInput,
        type: z.enum(["python", "node", "agent"]),
        ...jobFields,
        description: jobFields.description.optional(),
        inputs: jobFields.inputs.optional(),
        requirements: jobFields.requirements.optional(),
        requiredKeys: jobFields.requiredKeys.optional(),
        schedule: jobFields.schedule.optional(),
        files: z
          .record(z.string().max(200), z.string().max(100_000))
          .optional()
          .describe("python/node: path in the job folder → file text, e.g. { \"main.py\": \"...\" }. Up to 20 files."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args) => {
      const { url: _u, namespaceId: _n, slug: _s, ...spec } = args;
      const r = await call(args, { method: "POST", path: "/api/jobs/save", body: spec });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
      if (r.ref) deps.changed?.(r.ref);
      const body = (r.out.body ?? {}) as Record<string, unknown>;
      return { ...text(savedText(body, "Created")), structuredContent: body };
    },
  );

  server.registerTool(
    "papr_update_job",
    {
      title: "Automations · Update job",
      description:
        "Change any job of the app (made here or in Papr Work): only the fields you pass change, everything else is kept. " +
        "files: path → new text, or null to delete. Saved like a change in Papr Work, so the owner's Mac picks it up. " +
        "Call papr_get_job first. Owner or team only. Confirm with the user first.",
      inputSchema: z.object({
        ...appInput,
        jobId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
        name: jobFields.name.optional(),
        description: jobFields.description.optional(),
        command: jobFields.command.optional(),
        inputs: jobFields.inputs.optional(),
        requirements: jobFields.requirements.optional(),
        requiredKeys: jobFields.requiredKeys.optional(),
        schedule: jobFields.schedule.optional(),
        files: z.record(z.string().max(200), z.string().max(100_000).nullable()).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const { url: _u, namespaceId: _n, slug: _s, ...spec } = args;
      const r = await call(args, { method: "POST", path: "/api/jobs/save", body: spec });
      if (r.error) return r.error;
      if (r.out.status >= 400) return fail(errorText(r.out, deps.appsBaseUrl));
      if (r.ref) deps.changed?.(r.ref);
      const body = (r.out.body ?? {}) as Record<string, unknown>;
      return { ...text(savedText(body, "Updated")), structuredContent: body };
    },
  );
}
