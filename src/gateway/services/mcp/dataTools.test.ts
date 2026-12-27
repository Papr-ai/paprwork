import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { capRows, registerDataTools, type Tunnel } from "./dataTools.js";
import { TunnelError, type TunnelRequest } from "./apiTunnel.js";

const REF = { namespaceId: "ns1", slug: "crm" };

const ACTIONS = [{ name: "list_candidates", effect: "read" }, { name: "send_offer", effect: "external" }];

async function connect(tunnel: Tunnel, allowed = () => true) {
  const server = new McpServer({ name: "t", version: "0" });
  registerDataTools(server, {
    tunnel,
    allowed,
    actionsOf: () => ACTIONS,
    resolve: (i) => {
      if (i.slug === "crm" || i.url) return REF;
      throw new TunnelError("Give the app's apps.papr.ai link, or its namespaceId and slug.");
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const txt = (r: { content: unknown }) => (r.content as { text: string }[])[0].text;

describe("data and job tools", () => {
  it("registers the data tools with read-only vs destructive hints", async () => {
    const c = await connect(async () => ({ status: 200, body: {} }));
    const tools = (await c.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["papr_create_job", "papr_db_migrate", "papr_db_query", "papr_db_read", "papr_db_schema", "papr_db_write", "papr_get_job", "papr_job_status", "papr_list_jobs", "papr_run_job", "papr_run_read_action", "papr_update_job"]);
    const hint = (n: string) => tools.find((t) => t.name === n)!.annotations;
    expect(hint("papr_db_query")?.readOnlyHint).toBe(true);
    expect(hint("papr_db_write")?.destructiveHint).toBe(true);
    expect(hint("papr_db_read")?.readOnlyHint).toBe(true);
    expect(hint("papr_run_read_action")?.readOnlyHint).toBe(true);
    expect(hint("papr_run_job")?.destructiveHint).toBe(true);
  });

  it("query goes through the tunnel with sql and params", async () => {
    const seen: TunnelRequest[] = [];
    const c = await connect(async (req) => { seen.push(req); return { status: 200, body: { rows: [{ id: 1 }, { id: 2 }] } }; });
    const r = await c.callTool({ name: "papr_db_query", arguments: { slug: "crm", sql: "SELECT id FROM leads WHERE x = ?", params: ["a"] } });
    expect(seen[0]).toMatchObject({ ...REF, method: "POST", path: "/api/db/query", body: { sql: "SELECT id FROM leads WHERE x = ?", params: ["a"] } });
    expect(r.structuredContent).toEqual({ rows: [{ id: 1 }, { id: 2 }], truncated: false });
  });

  it("passes the host's refusal through (read-only guard, access)", async () => {
    const c = await connect(async () => ({ status: 400, body: { error: "Only SELECT queries are allowed" } }));
    const r = await c.callTool({ name: "papr_db_query", arguments: { slug: "crm", sql: "DELETE FROM leads" } });
    expect(r.isError).toBe(true);
    expect(txt(r)).toBe("Only SELECT queries are allowed");
  });

  it("write reports rows changed", async () => {
    const c = await connect(async () => ({ status: 200, body: { rowsAffected: 3 } }));
    const r = await c.callTool({ name: "papr_db_write", arguments: { slug: "crm", sql: "UPDATE leads SET a = 1" } });
    expect(txt(r)).toBe("Done: 3 row(s) changed.");
  });

  it("migrate sends the DDL to /api/db/migrate and reports the role error plainly", async () => {
    const seen: TunnelRequest[] = [];
    const ok = await connect(async (req) => (seen.push(req), { status: 200, body: { ok: true } }));
    const r = await ok.callTool({ name: "papr_db_migrate", arguments: { slug: "crm", sql: "ALTER TABLE leads ADD COLUMN score INTEGER" } });
    expect(txt(r)).toMatch(/Schema updated/);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/db/migrate", body: { sql: "ALTER TABLE leads ADD COLUMN score INTEGER" } });
    const denied = await connect(async () => ({ status: 403, body: { error: "Only the app's owner, team or contributors can change its schema.", code: "role_cannot_migrate" } }));
    const d = await denied.callTool({ name: "papr_db_migrate", arguments: { slug: "crm", sql: "CREATE TABLE t (id TEXT PRIMARY KEY)" } });
    expect(d.isError).toBe(true);
    expect(txt(d)).toMatch(/owner, team or contributors/);
  });

  it("create job sends the spec (not the app ref) to /api/jobs/save and says how to run it", async () => {
    const seen: TunnelRequest[] = [];
    const c = await connect(async (req) => (seen.push(req), { status: 200, body: { job: { id: "j9", name: "Enrich" }, created: true } }));
    const r = await c.callTool({
      name: "papr_create_job",
      arguments: { slug: "crm", type: "python", name: "Enrich", command: "python3 main.py", files: { "main.py": "print(1)" }, inputs: [{ name: "LIMIT" }] },
    });
    expect(seen[0]).toMatchObject({ ...REF, method: "POST", path: "/api/jobs/save" });
    expect(seen[0].body).toEqual({ type: "python", name: "Enrich", command: "python3 main.py", files: { "main.py": "print(1)" }, inputs: [{ name: "LIMIT" }] });
    expect(txt(r)).toBe("Created Enrich (j9). Run it with papr_run_job, then papr_job_status.");
  });

  it("update job passes jobId, null deletes, and the desktop-job refusal", async () => {
    const seen: TunnelRequest[] = [];
    const ok = await connect(async (req) => (seen.push(req), { status: 200, body: { job: { id: "j9", name: "Enrich" }, created: false } }));
    await ok.callTool({ name: "papr_update_job", arguments: { slug: "crm", jobId: "j9", files: { "old.py": null }, schedule: null } });
    expect(seen[0].body).toEqual({ jobId: "j9", files: { "old.py": null }, schedule: null });
    const desktop = await connect(async () => ({ status: 409, body: { error: "This job was made in Papr Work, so change it there or with papr_ask_pen; changes made here would be overwritten." } }));
    const d = await desktop.callTool({ name: "papr_update_job", arguments: { slug: "crm", jobId: "j1", description: "x" } });
    expect(d.isError).toBe(true);
    expect(txt(d)).toMatch(/papr_ask_pen/);
  });

  it("get job reads /api/jobs/get/:id; role refusal is plain", async () => {
    const c = await connect(async (req) => {
      expect(req).toMatchObject({ method: "GET", path: "/api/jobs/get/j9" });
      return { status: 200, body: { job: { id: "j9" }, files: { "main.py": "x" }, editable: true } };
    });
    const r = await c.callTool({ name: "papr_get_job", arguments: { slug: "crm", jobId: "j9" } });
    expect(r.structuredContent).toEqual({ job: { id: "j9" }, files: { "main.py": "x" }, editable: true });
    const denied = await connect(async () => ({ status: 403, body: { error: "Only the app's owner or team can see job code or create and change jobs." } }));
    const d = await denied.callTool({ name: "papr_get_job", arguments: { slug: "crm", jobId: "j9" } });
    expect(txt(d)).toMatch(/^Papr refused: Only the app's owner or team/);
    const bad = await c.callTool({ name: "papr_get_job", arguments: { slug: "crm", jobId: "../x" } });
    expect(bad.isError).toBe(true);
  });

  it("write denied for view-only users says so", async () => {
    const c = await connect(async () => ({ status: 403, body: { error: "Write not allowed for this link" } }));
    const r = await c.callTool({ name: "papr_db_write", arguments: { slug: "crm", sql: "UPDATE leads SET a = 1" } });
    expect(r.isError).toBe(true);
    expect(txt(r)).toMatch(/Write not allowed/);
  });

  it("run job: desktop-only jobs return a download link, not an error", async () => {
    const c = await connect(async () => ({ status: 409, body: { error: "desktop_required", message: "LinkedIn sync only runs in Papr Work desktop.", downloadUrl: "https://papr.ai/download" } }));
    const r = await c.callTool({ name: "papr_run_job", arguments: { slug: "crm", jobId: "j1" } });
    expect(r.isError).toBeFalsy();
    expect(txt(r)).toBe("LinkedIn sync only runs in Papr Work desktop. Get it at https://papr.ai/download");
  });

  it("run job starts in the background", async () => {
    const seen: TunnelRequest[] = [];
    const c = await connect(async (req) => { seen.push(req); return { status: 200, body: { jobId: "j1", status: "running" } }; });
    await c.callTool({ name: "papr_run_job", arguments: { slug: "crm", jobId: "j1", params: { MODE: "x" } } });
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/jobs/run", body: { jobId: "j1", params: { MODE: "x" } } });
  });

  it("job status tells an authorized caller why a run failed", async () => {
    const c = await connect(async (req) => {
      expect(req.path).toBe("/api/jobs/status/j1");
      return { status: 200, body: { name: "Sync", status: "failed", error: "boom", lastOutput: "line1\nline2", secret: "x" } };
    });
    const r = await c.callTool({ name: "papr_job_status", arguments: { slug: "crm", jobId: "j1" } });
    expect(txt(r)).toBe("Sync: failed\nError: boom\nOutput:\nline1\nline2");
    expect(r.structuredContent).toEqual({ name: "Sync", status: "failed", error: "boom", lastOutput: "line1\nline2" });
  });

  it("job status shows state only when the host withheld output (anonymous link)", async () => {
    const c = await connect(async () => ({ status: 200, body: { id: "j1", name: "Sync", status: "completed" } }));
    const r = await c.callTool({ name: "papr_job_status", arguments: { slug: "crm", jobId: "j1" } });
    expect(txt(r)).toBe("Sync: completed");
    expect(r.structuredContent).toEqual({ id: "j1", name: "Sync", status: "completed" });
  });

  it("job status keeps only the tail of long output", async () => {
    const long = "a".repeat(5_000) + "THE-END";
    const c = await connect(async () => ({ status: 200, body: { status: "failed", lastOutput: long } }));
    const r = await c.callTool({ name: "papr_job_status", arguments: { slug: "crm", jobId: "j1" } });
    const out = (r.structuredContent as { lastOutput: string }).lastOutput;
    expect(out.length).toBe(4_000);
    expect(out.endsWith("THE-END")).toBe(true);
  });

  it("run job returns the run's result when the host includes it", async () => {
    const c = await connect(async () => ({ status: 200, body: { jobId: "j1", status: "failed", error: "Missing column", lastOutput: "trace" } }));
    const r = await c.callTool({ name: "papr_run_job", arguments: { slug: "crm", jobId: "j1" } });
    expect(r.structuredContent).toMatchObject({ jobId: "j1", status: "failed", error: "Missing column", lastOutput: "trace" });
  });

  it("desktop-queued run says what Papr Work reported", async () => {
    const c = await connect(async () => ({ status: 200, body: { jobId: "j1", status: "queued_on_desktop", lastOutput: "Queued on Shawkat's Mac." } }));
    const r = await c.callTool({ name: "papr_run_job", arguments: { slug: "crm", jobId: "j1" } });
    expect(txt(r)).toBe("Queued on Shawkat's Mac. Check it with papr_job_status.");
  });

  it("rejects a job id that could change the path", async () => {
    const c = await connect(async () => { throw new Error("should not be called"); });
    const r = await c.callTool({ name: "papr_job_status", arguments: { slug: "crm", jobId: "../x" } });
    expect(r.isError).toBe(true);
  });

  it("list jobs flags desktop-only ones", async () => {
    const c = await connect(async () => ({ status: 200, body: { jobs: [{ id: "j1", name: "Sync", status: "completed", executionCapability: "local-only" }] } }));
    const r = await c.callTool({ name: "papr_list_jobs", arguments: { slug: "crm" } });
    expect(txt(r)).toBe("- Sync (j1): completed · needs Papr Work desktop\n  inputs: none (runs as-is)");
  });

  it("list jobs shows the inputs papr_run_job takes", async () => {
    const c = await connect(async () => ({
      status: 200,
      body: { jobs: [{ id: "scout", name: "Scout", status: "idle", description: "Find companies", inputs: ["ICP", "LIMIT"] }] },
    }));
    const r = await c.callTool({ name: "papr_list_jobs", arguments: { slug: "crm" } });
    expect(txt(r)).toBe("- Scout (scout): idle · Find companies\n  inputs: ICP, LIMIT");
  });

  it("list jobs explains declared inputs: what to pass, optional, example", async () => {
    const c = await connect(async () => ({
      status: 200,
      body: { jobs: [{ id: "b", name: "Brief", status: "idle", inputs: ["COMPANY", "TONE", "X"],
        inputSpecs: [{ name: "COMPANY", description: "Company domain", example: "acme.com" }, { name: "TONE", required: false }] }] },
    }));
    const r = await c.callTool({ name: "papr_list_jobs", arguments: { slug: "crm" } });
    expect(txt(r)).toBe("- Brief (b): idle\n  inputs: COMPANY (Company domain; e.g. acme.com), TONE (optional), X");
  });

  it("list jobs names the keys a job uses, never values", async () => {
    const c = await connect(async () => ({ status: 200, body: { jobs: [{ id: "s", name: "Scout", status: "idle", inputs: [], keys: ["EXA_API_KEY"] }] } }));
    const r = await c.callTool({ name: "papr_list_jobs", arguments: { slug: "crm" } });
    expect(txt(r)).toContain("keys: EXA_API_KEY (from the user's Papr vault");
  });

  it("run job turns credentials_required into the setup link", async () => {
    const c = await connect(async () => ({ status: 422, body: { error: "credentials_required", missing: ["LINKEDIN_LI_AT"], setupUrl: "/ns/crm/credentials/setup?returnTo=x" } }));
    const r = await c.callTool({ name: "papr_run_job", arguments: { slug: "crm", jobId: "j1" } });
    expect(r.isError).toBe(true);
    expect(txt(r)).toMatch(/LINKEDIN_LI_AT/);
    expect(txt(r)).toMatch(/credentials\/setup/);
  });

  it("blocks apps this connector doesn't show", async () => {
    const c = await connect(async () => { throw new Error("should not be called"); }, () => false);
    const r = await c.callTool({ name: "papr_db_schema", arguments: { slug: "crm" } });
    expect(r.isError).toBe(true);
    expect(txt(r)).toMatch(/isn't available in this connector/);
  });

  it("db_read sends table + filters to /api/db/acl-read, never SQL", async () => {
    const seen: TunnelRequest[] = [];
    const c = await connect(async (req) => { seen.push(req); return { status: 200, body: { rows: [{ id: 1 }], filtered: true } }; });
    const r = await c.callTool({ name: "papr_db_read", arguments: { slug: "crm", table: "candidates", columns: ["id"], where: [{ column: "stage", value: "onsite" }], limit: 5 } });
    expect(seen[0]).toMatchObject({ ...REF, method: "POST", path: "/api/db/acl-read", body: { table: "candidates", columns: ["id"], where: [{ column: "stage", value: "onsite" }], limit: 5 } });
    expect(JSON.stringify(seen[0].body)).not.toMatch(/sql/i);
    expect(txt(r)).toMatch(/^1 rows \(only rows shared with the user\)/);
  });

  it("db_read rejects table names that aren't plain identifiers", async () => {
    const c = await connect(async () => { throw new Error("should not be called"); });
    const r = await c.callTool({ name: "papr_db_read", arguments: { slug: "crm", table: "x; DROP TABLE y" } });
    expect(r.isError).toBe(true);
  });

  it("private-table refusal on db_query points to papr_db_read", async () => {
    const c = await connect(async () => ({ status: 403, body: { error: 'Table "candidates" is private', code: "table_private" } }));
    const r = await c.callTool({ name: "papr_db_query", arguments: { slug: "crm", sql: "SELECT * FROM candidates" } });
    expect(txt(r)).toMatch(/papr_db_read/);
  });

  it("run_read_action runs read actions only", async () => {
    const seen: TunnelRequest[] = [];
    const c = await connect(async (req) => { seen.push(req); return { status: 200, body: { candidates: [] } }; });
    const ok = await c.callTool({ name: "papr_run_read_action", arguments: { slug: "crm", action: "list_candidates", params: { limit: 5 } } });
    expect(ok.isError).toBeFalsy();
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/app/backend/list_candidates", body: { params: { limit: "5" } } });
    const write = await c.callTool({ name: "papr_run_read_action", arguments: { slug: "crm", action: "send_offer" } });
    expect(write.isError).toBe(true);
    expect(txt(write)).toMatch(/card/);
    const unknown = await c.callTool({ name: "papr_run_read_action", arguments: { slug: "crm", action: "nope" } });
    expect(txt(unknown)).toMatch(/list_candidates/);
    expect(seen).toHaveLength(1);
  });

  it("unknown app ref gives a plain hint", async () => {
    const c = await connect(async () => ({ status: 200, body: {} }));
    const r = await c.callTool({ name: "papr_db_schema", arguments: { slug: "nope" } });
    expect(r.isError).toBe(true);
    expect(txt(r)).toMatch(/apps\.papr\.ai link/);
  });
});

it("capRows caps at 200", () => {
  const rows = Array.from({ length: 250 }, (_, i) => i);
  expect(capRows(rows)).toMatchObject({ truncated: true });
  expect(capRows(rows).rows).toHaveLength(200);
});
