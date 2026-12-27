/**
 * PR 0 spike: the MCP endpoint end to end against a real Express app.
 *
 * The fake /api handlers live on the same app the tunnel loops back into, so these
 * tests exercise the real path: bearer auth → McpServer → papr_api → loopback HTTP →
 * /api handler, with the caller's headers asserted on the way in.
 */
import express, { type Express } from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { checkResourceAllowed, InMemoryTransport, OAuthError, OAuthErrorCode, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { assertTunnelAllowed, dispatchTunnel, type TunnelRequest } from "./apiTunnel.js";
import { callerFromClaims, CLAIM_OBJECT_ID, CLAIM_SESSION } from "./auth.js";
import type { McpEndpointConfig } from "./config.js";
import { appCardUri, buildMcpServer, DATABASE_TOOLSET, parseToolset, catalogBudgetMs, FIRST_RUN_NOTE, parseAppRef, registerMcpRoutes, requestNeedsCatalog, SPIKE_CARD_URI, APPS_CARD_URI } from "./server.js";
import { fetchPublishedCardsManifest } from "./apiTunnel.js";
import { clearCatalogCache, type CatalogDeps } from "./catalog.js";
import { inlineExtAppsBundle } from "./spikeCard.js";

const GOOD = "good-token";
const caller = { sessionToken: "r:parse-session", userId: "user123", email: "a@papr.ai", subject: "google|1" };

const verifier: OAuthTokenVerifier = {
  async verifyAccessToken(token) {
    if (token !== GOOD) throw new OAuthError(OAuthErrorCode.InvalidToken, "bad token");
    return { token, clientId: "claude", scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 600, extra: { caller } };
  },
};

const CARDS_JSON = {
  version: 1,
  summary: "Find warm leads on LinkedIn and draft outreach",
  views: {
    status: { kind: "status", from: "pipeline-summary", file: "status.html", bytes: 100 },
    draft: {
      kind: "action",
      action: "draft-message",
      file: "draft.html",
      bytes: 100,
      actionSpec: {
        name: "draft-message",
        description: "Draft a message",
        effect: "write",
        input: { type: "object", properties: { lead: { type: "string" }, tone: { type: "string", enum: ["warm", "direct"] } }, required: ["lead"] },
      },
    },
    send: {
      kind: "approval",
      action: "send-messages",
      file: "send.html",
      bytes: 100,
      actionSpec: { name: "send-messages", effect: "external", runsOn: "mac", input: { type: "object", properties: { lead: { type: "string" }, message: { type: "string" } }, required: ["lead", "message"] } },
    },
  },
};
let catalogLoads = 0;

let server: Server;
let base: string;
const seen: Array<Record<string, string | undefined>> = [];

function fakeApi(app: Express): void {
  const record = (req: express.Request): void => {
    seen.push({
      path: req.path,
      session: req.header("x-session-token"),
      user: req.header("x-papr-external-user-id"),
      ns: req.header("x-papr-namespace-id"),
      slug: req.header("x-papr-slug"),
    });
  };
  app.get("/api/access", (req, res) => {
    record(req);
    res.json({ canRead: req.header("x-papr-slug") !== "private-app", canWrite: false, loggedIn: true });
  });
  app.get("/ns1/linkedin-outreach/dist/cards/:file", (req, res) => {
    record(req);
    if (req.params.file === "cards.json") return void res.json(CARDS_JSON);
    if (req.params.file !== "status.html") return void res.status(404).send("Not found");
    res.type("html").send("<!doctype html><title>status card</title>");
  });
  app.post("/api/db/query", (req, res) => {
    record(req);
    res.json({ rows: [{ name: "campaigns" }, { name: "replies" }], columns: ["name"], count: 2, sql: req.body.sql });
  });
}

beforeAll(async () => {
  // These suites cover dedicated per-app tools; search-first (the default, 0) has its own suite below.
  process.env.PAPR_MCP_DEDICATED_APP_TOOLS = "45";
  const app = express();
  app.use(express.json());
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  const config: McpEndpointConfig = {
    resourceUrl: `${base}/mcp`,
    issuer: "https://papr.auth0.com/",
    audience: `${base}/mcp`,
    appsBaseUrl: "https://apps.papr.ai",
    loopbackPort: port,
  };
  // Real loopback for cards.json; only memory's app list is stubbed.
  const catalog: CatalogDeps = {
    async listAccessibleApps() {
      catalogLoads++;
      return [
        { appId: "a1", namespaceId: "ns1", slug: "linkedin-outreach", name: "LinkedIn Outreach", author: "Shawkat", publisherUserId: "user123", updatedAt: "2026-10-01" },
        { appId: "a2", namespaceId: "ns1", slug: "no-cards", name: "No Cards", author: "Sofia", publisherUserId: "teammate", updatedAt: "2026-11-01" },
      ];
    },
    loadCardsManifest: (c, ref) => fetchPublishedCardsManifest(port, c, ref),
    async listCommunityApps() {
      return [
        { appId: "c1", namespaceId: "ns9", slug: "seo-audit", name: "SEO Audit", author: "Papr", description: "Technical SEO audit of a site",
          cards: { version: 1, views: { report: { kind: "status", from: "audits", title: "Audit report" } } } as never, community: true },
      ];
    },
  };
  const community = () => async () => [
    { appId: "a1", namespaceId: "ns1", slug: "linkedin-outreach", title: "LinkedIn Outreach", installs: 900, category: "Sales", url: "u1" },
    { appId: "c1", namespaceId: "pub", slug: "scout", title: "Scout", installs: 120, category: "Sales", headline: "Look-alike customers", url: "https://apps.papr.ai/pub/scout" },
    { appId: "c2", namespaceId: "pub", slug: "reddit-research", title: "Reddit Research Agent", installs: 40, category: "Research", url: "https://apps.papr.ai/pub/reddit-research" },
  ];
  registerMcpRoutes(app, { port, verifier, config, catalog, handoff: fakeHandoff, community, listing: { reviewed: new Set(["ns1/reviewed-app"]) } });
  fakeApi(app);
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const handoffCalls: Array<{ caller: unknown; intent: unknown }> = [];
async function fakeHandoff(c: unknown, intent: unknown) {
  handoffCalls.push({ caller: c, intent });
  return { url: "papr://auth/handoff?code=abc", expiresAt: "2027-01-01T00:00:00Z" };
}

/**
 * Every endpoint test runs as both kinds of Claude: a 2025-era client (initialize) and a
 * 2026-07-28 client (server/discover + per-request envelope), which Claude now sends.
 */
const ERAS = ["legacy", "modern"] as const;
let era: (typeof ERAS)[number] = "legacy";

async function connect(pathname = "/mcp"): Promise<Client> {
  const client = new Client(
    { name: "test-claude", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : undefined,
  );
  const transport = new StreamableHTTPClientTransport(new URL(`${base}${pathname}`), {
    requestInit: { headers: { Authorization: `Bearer ${GOOD}` } },
  });
  await client.connect(transport);
  return client;
}

describe.each(ERAS)("%s-era client", (e) => {
  beforeAll(() => {
    era = e;
  });

  it("speaks the client's protocol era, with Papr's instructions", async () => {
    const client = await connect();
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getInstructions()).toContain("Papr runs the user's ongoing work");
    await client.close();
  });

  describe("MCP endpoint auth", () => {
    it("advertises Auth0 via RFC 9728 protected-resource metadata", async () => {
      const res = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
      const body = (await res.json()) as { resource: string; authorization_servers: string[] };
      expect(body.resource).toBe(`${base}/mcp`);
      expect(body.authorization_servers).toEqual(["https://papr.auth0.com/"]);
    });

    it("answers 401 with resource_metadata so Claude shows Connect", async () => {
      const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
    });

    it("rejects tokens without the Papr session claims", () => {
      expect(() => callerFromClaims({ sub: "x" })).toThrow(/setup isn't finished/);
      expect(callerFromClaims({ sub: "x", [CLAIM_SESSION]: "r:s", [CLAIM_OBJECT_ID]: "u1" }).userId).toBe("u1");
    });
  });

  describe("MCP endpoint tools and card", () => {
    it("lists the open tool with its card and hides papr_api from the model", async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const open = tools.find((t) => t.name === "papr_open_app");
      const api = tools.find((t) => t.name === "papr_api");
      expect((open?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(SPIKE_CARD_URI);
      expect((api?._meta as { ui?: { visibility?: string[] } })?.ui?.visibility).toEqual(["app"]);
      await client.close();
    });

    it("serves the card as a single self-contained MCP App HTML", async () => {
      const client = await connect();
      const { contents } = await client.readResource({ uri: SPIKE_CARD_URI });
      const html = String((contents[0] as { text?: string }).text);
      expect(contents[0].mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(html).toContain('"ui/initialize"');
      expect(html).toContain("papr_card_html");
      expect(html).toContain("Built on");
      expect(html).not.toMatch(/<script[^>]+src=/);
      expect((contents[0] as { _meta?: { ui?: { csp?: unknown } } })._meta?.ui?.csp).toBeTruthy();
      await client.close();
    });

    it("opens an app the caller can read, and refuses one they can't", async () => {
      const client = await connect();
      const ok = await client.callTool({ name: "papr_open_app", arguments: { url: "https://apps.papr.ai/ns1/linkedin-outreach" } });
      expect(ok.isError).toBeFalsy();
      expect(ok.structuredContent).toMatchObject({ namespaceId: "ns1", slug: "linkedin-outreach", openUrl: "https://apps.papr.ai/ns1/linkedin-outreach" });
      const denied = await client.callTool({ name: "papr_open_app", arguments: { namespaceId: "ns1", slug: "private-app" } });
      expect(denied.isError).toBe(true);
      await client.close();
    });

    it("tunnels a card's /api/db/query as the signed-in user", async () => {
      seen.length = 0;
      const client = await connect();
      const out = await client.callTool({
        name: "papr_api",
        arguments: { namespaceId: "ns1", slug: "linkedin-outreach", method: "POST", path: "/api/db/query", body: { sql: "SELECT 1" } },
      });
      expect(out.isError).toBeFalsy();
      expect(out.structuredContent).toMatchObject({ status: 200, body: { count: 2 } });
      expect(seen).toEqual([{ path: "/api/db/query", session: "r:parse-session", user: "user123", ns: "ns1", slug: "linkedin-outreach" }]);
      await client.close();
    });

    it("refuses paths outside the card allowlist", async () => {
      const client = await connect();
      const out = await client.callTool({
        name: "papr_api",
        arguments: { namespaceId: "ns1", slug: "a", method: "POST", path: "/api/bash/run", body: {} },
      });
      expect(out.isError).toBe(true);
      expect(out.structuredContent).toMatchObject({ status: 403 });
      await client.close();
    });
  });

  describe("published app cards", () => {
    it("serves dist/cards/{view}.html as an MCP App resource, read as the caller", async () => {
      seen.length = 0;
      const client = await connect();
      const uri = appCardUri("ns1", "linkedin-outreach", "status");
      const { contents } = await client.readResource({ uri });
      expect(contents[0]).toMatchObject({ uri, mimeType: RESOURCE_MIME_TYPE });
      expect(String((contents[0] as { text?: string }).text)).toContain("status card");
      expect(seen[0]).toMatchObject({ path: "/ns1/linkedin-outreach/dist/cards/status.html", session: "r:parse-session", user: "user123" });
      const versioned = await client.readResource({ uri: appCardUri("ns1", "linkedin-outreach", "status", "2026-10-11T00:00:00Z") });
      expect(String((versioned.contents[0] as { text?: string }).text)).toContain("status card");
      await client.close();
    });

    it("errors clearly for a view that wasn't published, and rejects bad refs", async () => {
      const client = await connect();
      await expect(client.readResource({ uri: appCardUri("ns1", "linkedin-outreach", "inbox") })).rejects.toThrow(/isn't published/);
      await expect(client.readResource({ uri: appCardUri("ns1", "linkedin-outreach", "..") })).rejects.toThrow();
      await client.close();
    });
  });

  describe("api tunnel guards", () => {
    const r = (p: Partial<TunnelRequest>): TunnelRequest => ({ namespaceId: "ns1", slug: "app", method: "POST", path: "/api/db/query", ...p });
    it.each([
      ["traversal", { path: "/api/db/../bash/run" }],
      ["credentials", { path: "/api/credentials/client-keys" }],
      ["wrong method", { method: "GET" as const, path: "/api/db/write" }],
      ["bad slug", { slug: "../x" }],
      ["GET with body", { method: "GET" as const, path: "/api/access", body: {} }],
    ])("blocks %s", (_n, p) => expect(() => assertTunnelAllowed(r(p))).toThrow());

    it("allows backend actions and job status", () => {
      expect(() => assertTunnelAllowed(r({ path: "/api/app/backend/create-campaign" }))).not.toThrow();
      expect(() => assertTunnelAllowed(r({ method: "GET", path: "/api/jobs/status/job_1" }))).not.toThrow();
    });

    it("schema changes are for Papr's own tools only, never card code (papr_api)", () => {
      expect(() => assertTunnelAllowed(r({ path: "/api/db/migrate" }))).toThrow(/not available to cards/);
      expect(() => assertTunnelAllowed(r({ path: "/api/db/migrate" }), { tools: true })).not.toThrow();
      for (const [method, path] of [["GET", "/api/jobs/get/j1"], ["POST", "/api/jobs/save"]] as const) {
        expect(() => assertTunnelAllowed(r({ method, path, ...(method === "GET" ? { body: undefined } : {}) }))).toThrow(/not available to cards/);
        expect(() => assertTunnelAllowed(r({ method, path, ...(method === "GET" ? { body: undefined } : {}) }), { tools: true })).not.toThrow();
      }
      expect(() => assertTunnelAllowed(r({ path: "/api/db/exec" }), { tools: true })).toThrow();
    });

    it("never forwards a body to fetch for a blocked call", async () => {
      let called = false;
      const fake = (async () => { called = true; return new Response("{}"); }) as typeof fetch;
      await expect(dispatchTunnel(1, caller, r({ path: "/api/bash/run" }), fake)).rejects.toThrow();
      expect(called).toBe(false);
    });
  });

  describe("helpers", () => {
    it("parses apps.papr.ai links", () => {
      expect(parseAppRef({ url: "https://apps.papr.ai/85ZIB7mD1V/new-shelf/index.html" })).toEqual({ namespaceId: "85ZIB7mD1V", slug: "new-shelf" });
      expect(() => parseAppRef({})).toThrow();
    });

    it("turns the ext-apps ESM export list into a global", () => {
      const out = inlineExtAppsBundle("var a=1,b=2;export{a as App,b as X,c};");
      expect(out).toContain('globalThis.McpApps={"App":a,"X":b,"c":c};');
      expect(out).not.toContain("export{");
    });
  });

  describe("per-app tools", () => {
    it("every tool has a title and a read-only/write label (directory review reads these)", async () => {
      clearCatalogCache();
      const client = await connect();
      const { tools } = await client.listTools();
      const missing = tools.filter((t) => !t.title || typeof t.annotations?.readOnlyHint !== "boolean").map((t) => t.name);
      expect(missing).toEqual([]);
      const writes = tools.filter((t) => t.annotations?.readOnlyHint === false && typeof t.annotations?.destructiveHint !== "boolean");
      expect(writes.map((t) => t.name)).toEqual([]);
    });

    it("lists one tool per published view, each pointing at its card", async () => {
      clearCatalogCache();
      const client = await connect();
      const { tools } = await client.listTools();
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      expect(Object.keys(byName)).toEqual(
        expect.arrayContaining(["linkedin-outreach_status", "linkedin-outreach_draft", "linkedin-outreach_send", "papr_list_apps"]),
      );
      expect(tools.some((t) => t.name.startsWith("no-cards"))).toBe(false);
      const status = byName["linkedin-outreach_status"];
      expect((status._meta as { ui: { resourceUri: string } }).ui.resourceUri).toMatch(/^ui:\/\/papr\/app\/ns1\/linkedin-outreach\/status@[0-9a-f]{10}$/);
      expect(status.annotations?.readOnlyHint).toBe(true);
      expect(status.description).toMatch(/LinkedIn Outreach.*live card.*warm leads/);
      const send = byName["linkedin-outreach_send"];
      expect(send.description).toMatch(/nothing happens until the user clicks Approve/);
      expect(send.description).toMatch(/Mac/);
      expect(send.inputSchema.required).toEqual(["lead", "message"]);
      // Action tools prefill: nothing required, enum preserved.
      const draft = byName["linkedin-outreach_draft"];
      expect(draft.inputSchema.required ?? []).toEqual([]);
      expect((draft.inputSchema.properties as Record<string, { enum?: string[] }>).tone.enum).toEqual(["warm", "direct"]);
      await client.close();
    });

    it("opening an approval card proposes without running anything", async () => {
      const client = await connect();
      seen.length = 0;
      const out = await client.callTool({ name: "linkedin-outreach_send", arguments: { lead: "Ada", message: "Hi Ada" } });
      expect(out.isError).toBeFalsy();
      expect(out.structuredContent).toMatchObject({
        namespaceId: "ns1",
        slug: "linkedin-outreach",
        title: "LinkedIn Outreach",
        publisher: "Shawkat",
        view: "send",
        data: { proposal: { lead: "Ada", message: "Hi Ada" }, params: { lead: "Ada", message: "Hi Ada" } },
      });
      expect(seen.some((r) => r.path?.startsWith("/api/app/backend"))).toBe(false);
      await client.close();
    });

    it("lists apps for discovery", async () => {
      const client = await connect();
      const out = await client.callTool({ name: "papr_list_apps", arguments: {} });
      const apps = (out.structuredContent as { apps: Array<{ title: string; tools: string[] }> }).apps;
      expect(apps).toHaveLength(2); // apps without cards are listed too
      expect(apps.find((a) => a.title === "LinkedIn Outreach")).toMatchObject({ tools: ["linkedin-outreach_status", "linkedin-outreach_draft", "linkedin-outreach_send"] });
      // Newest first; yours vs your team's, with who shared it.
      expect(apps.map((a) => a.title)).toEqual(["No Cards", "LinkedIn Outreach"]);
      expect(apps[0]).toMatchObject({ owner: "team", by: "Sofia", hasCard: false, updatedAt: "2026-11-01" });
      expect(apps[1]).toMatchObject({ owner: "me", hasCard: true });
      expect(apps[1]).not.toHaveProperty("by");
      await client.close();
    });

    it("renders the apps card for papr_list_apps and papr_discover_apps", async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const uri = (n: string) => (tools.find((t) => t.name === n)?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri;
      expect(uri("papr_list_apps")).toBe(APPS_CARD_URI);
      expect(uri("papr_discover_apps")).toBe(APPS_CARD_URI);
      const { contents } = await client.readResource({ uri: APPS_CARD_URI });
      expect((contents[0] as { text: string }).text).toContain("papr_discover_apps");
      await client.close();
    });

    it("discovers every Community app: new ones first (most used first), then ones the user has, marked", async () => {
      const client = await connect();
      const out = await client.callTool({ name: "papr_discover_apps", arguments: {} });
      const sc = out.structuredContent as { view: string; apps: Array<{ slug: string; have?: boolean }>; categories: string[] };
      expect(sc.view).toBe("discover");
      // Already has linkedin-outreach: still shown, last, marked so the card says Open.
      expect(sc.apps.map((a) => [a.slug, a.have])).toEqual([["scout", false], ["reddit-research", false], ["linkedin-outreach", true]]);
      expect(sc.categories).toEqual(["Sales", "Research"]); // chips count every app, owned ones too
      expect((out.content as Array<{ text: string }>)[0].text).toContain("Scout: Look-alike customers (120 teams)");
      const sales = await client.callTool({ name: "papr_discover_apps", arguments: { category: "Sales" } });
      expect((sales.structuredContent as { apps: Array<{ slug: string }> }).apps.map((a) => a.slug)).toEqual(["scout", "linkedin-outreach"]);
      await client.close();
    });

    it("loads the catalog on initialize (instructions), skips it for card traffic, caches per user", async () => {
      clearCatalogCache();
      catalogLoads = 0;
      const client = await connect();
      expect(catalogLoads).toBe(1);
      expect(client.getInstructions()).toContain("- LinkedIn Outreach");
      clearCatalogCache();
      catalogLoads = 0;
      await client.callTool({ name: "papr_api", arguments: { namespaceId: "ns1", slug: "linkedin-outreach", method: "GET", path: "/api/access" } });
      expect(catalogLoads).toBe(0);
      await client.listTools();
      await client.listTools();
      expect(catalogLoads).toBe(1);
      await client.close();
    });

    it("knows which requests need the catalog", () => {
      expect(requestNeedsCatalog({ method: "tools/list" })).toBe(true);
      // Both eras' opening requests carry the instructions, which name the user's apps.
      expect(requestNeedsCatalog({ method: "initialize" })).toBe(true);
      expect(requestNeedsCatalog({ method: "server/discover" })).toBe(true);
      expect(catalogBudgetMs({ method: "server/discover" })).toBe(2_500);
      expect(catalogBudgetMs({ method: "tools/list" })).toBe(2_500);
      expect(requestNeedsCatalog({ method: "tools/call", params: { name: "x_status" } })).toBe(true);
      expect(requestNeedsCatalog({ method: "tools/call", params: { name: "papr_api" } })).toBe(false);
      expect(requestNeedsCatalog({ method: "resources/read" })).toBe(false);
      expect(requestNeedsCatalog([{ method: "ping" }, { method: "tools/list" }])).toBe(true);
    });
  });

  describe("accounts (PR 3)", () => {
    it("continue on Mac: one-time papr:// link minted as the caller, no catalog load", async () => {
      const client = await connect();
      const before = catalogLoads;
      const out = await client.callTool({ name: "papr_continue_on_mac", arguments: { namespaceId: "ns1", slug: "linkedin-outreach" } });
      expect(out.isError).toBeFalsy();
      expect((out.structuredContent as { url: string }).url).toBe("papr://auth/handoff?code=abc");
      expect(handoffCalls[handoffCalls.length - 1]).toEqual({ caller: expect.objectContaining({ userId: "user123" }), intent: { appNamespaceId: "ns1", appSlug: "linkedin-outreach" } });
      expect(catalogLoads).toBe(before);
      await client.close();
    });

    it("welcomes a just-provisioned user instead of 'no apps'", async () => {
      const server = buildMcpServer(
        { resourceUrl: "https://x/mcp", issuer: "https://i/", audience: "a", appsBaseUrl: "https://apps.papr.ai", loopbackPort: 1 },
        { ...caller, provisioned: ["workspace", "organization"] },
        [],
      );
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "t", version: "1" });
      await Promise.all([server.connect(a), client.connect(b)]);
      const out = await client.callTool({ name: "papr_list_apps", arguments: {} });
      expect((out.content as Array<{ text: string }>)[0].text).toBe(FIRST_RUN_NOTE);
      const { tools } = await client.listTools();
      expect(tools.some((t) => t.name === "papr_continue_on_mac")).toBe(false); // no handoff dep → no tool
      await client.close();
    });
  });

  describe("?toolset=database", () => {
    it("shows only Find + Database + Automations tools, with backend-focused instructions", async () => {
      const server = buildMcpServer(
        { resourceUrl: "https://x/mcp", issuer: "https://i/", audience: "a", appsBaseUrl: "https://apps.papr.ai", loopbackPort: 1 },
        caller,
        [],
        { toolset: "database", build: { start: async () => { throw new Error(); }, get: async () => { throw new Error(); } } },
      );
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "t", version: "1" });
      await Promise.all([server.connect(a), client.connect(b)]);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("papr_db_migrate");
      expect(names).toContain("papr_run_job");
      expect(names).toContain("papr_list_apps");
      expect(names.every((n) => DATABASE_TOOLSET.has(n))).toBe(true);
      expect(names).not.toContain("papr_build_app");
      expect(client.getInstructions()).toMatch(/backend for the artifacts and sites/);
      await client.close();
    });

    it("parses the query param; anything else is the full set", () => {
      expect(parseToolset("database")).toBe("database");
      expect(parseToolset(["Database"])).toBe("database");
      expect(parseToolset(undefined)).toBe("all");
      expect(parseToolset("apps")).toBe("all");
    });
  });

  describe("per-app connector URL (PR 3c)", () => {
    it("serves only that app's tools, with the same sign-in", async () => {
      clearCatalogCache();
      const client = await connect("/mcp/a/ns1/linkedin-outreach");
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names.filter((n) => n.startsWith("linkedin-outreach_")).length).toBeGreaterThan(0);
      expect(names.every((n) => n.startsWith("linkedin-outreach_") || n.startsWith("papr_"))).toBe(true);
      const listed = await client.callTool({ name: "papr_list_apps", arguments: {} });
      const apps = (listed.structuredContent as { apps: Array<{ connectorUrl: string }> }).apps;
      expect(apps).toHaveLength(1);
      expect(apps[0].connectorUrl).toBe(`${base}/mcp/a/ns1/linkedin-outreach`);
      await client.close();
    });

    it("binds job requests to the URL's namespace and app before loopback", async () => {
      const client = await connect("/mcp/a/ns1/linkedin-outreach");
      const names = (await client.listTools()).tools.map(t => t.name);
      expect(names).not.toContain("papr_search");
      expect(names).not.toContain("papr_build_app");
      seen.length = 0;
      for (const ref of [{ namespaceId: "ns2", slug: "linkedin-outreach" }, { namespaceId: "ns1", slug: "other" }]) {
        for (const name of ["papr_job_status", "papr_run_job"]) {
          const r = await client.callTool({ name, arguments: { ...ref, jobId: "demo" } });
          expect(r.isError).toBe(true);
          expect(JSON.stringify(r)).toContain("available in this connector");
        }
        const out = await client.callTool({ name: "papr_api", arguments: { ...ref, method: "GET", path: "/api/jobs/status/demo" } });
        expect(out.isError).toBe(true);
      }
      expect(seen).toEqual([]);
      await client.close();
    });

    it("advertises the shared resource (a path prefix) at the app's well-known URL", async () => {
      const res = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/a/ns1/linkedin-outreach`);
      expect(((await res.json()) as { resource: string }).resource).toBe(`${base}/mcp`);
      expect(checkResourceAllowed({ requestedResource: `${base}/mcp/a/ns1/linkedin-outreach`, configuredResource: `${base}/mcp` })).toBe(true);
    });

    it("401s without a token and 404s malformed app refs", async () => {
      const post = (p: string, auth?: string) =>
        fetch(`${base}${p}`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
      expect((await post("/mcp/a/ns1/linkedin-outreach")).status).toBe(401);
      expect((await post("/mcp/a/ns1/bad.slug", GOOD)).status).toBe(404);
    });
  });

  describe("parseAppRef slug-only", () => {
    it("resolves a slug from the user's catalog", () => {
      expect(parseAppRef({ slug: "Scenario" }, [{ namespaceId: "ns1", slug: "scenario" }])).toEqual({ namespaceId: "ns1", slug: "scenario" });
    });
    it("still errors on unknown slug", () => {
      expect(() => parseAppRef({ slug: "nope" }, [])).toThrow();
    });
  });
});

/** What Claude puts on the wire, without an SDK client in between. */
describe("protocol headers on the wire", () => {
  const ENVELOPE = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "claude", version: "x" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  async function post(version: string, body: unknown, modern = false): Promise<{ status: number; msg: { result?: Record<string, unknown>; error?: { message: string } } }> {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${GOOD}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": version,
        // 2026-07-28 requests name their method in a header too (the SDK client adds it).
        ...(modern ? { "mcp-method": (body as { method: string }).method } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    // 2025 answers may stream as SSE; take the JSON-RPC message from the data line.
    const json = text.startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? "{}");
    return { status: r.status, msg: JSON.parse(json) };
  }
  const names = (msg: { result?: Record<string, unknown> }): string[] => ((msg.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);

  it("2026-07-28: server/discover and tools/list with the envelope", async () => {
    const discover = await post("2026-07-28", { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: ENVELOPE } }, true);
    expect(discover.status).toBe(200);
    expect(JSON.stringify(discover.msg.result)).toContain("2026-07-28");
    const list = await post("2026-07-28", { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: ENVELOPE } }, true);
    expect(list.status).toBe(200);
    expect(names(list.msg)).toContain("papr_list_apps");
  });

  it("2025-style body with a 2026-07-28 header is served, not 400 (Claude, 2026-10-12)", async () => {
    const list = await post("2026-07-28", { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    expect(list.status).toBe(200);
    expect(names(list.msg)).toContain("papr_list_apps");
    const init = await post("2026-07-28", {
      jsonrpc: "2.0", id: 4, method: "initialize",
      params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "claude", version: "x" } },
    });
    expect(init.status).toBe(200);
    expect(init.msg.result?.protocolVersion).toBe("2025-11-25");
  });

  it("2025-11-25 traffic is unchanged", async () => {
    const list = await post("2025-11-25", { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} });
    expect(list.status).toBe(200);
    expect(names(list.msg)).toContain("papr_list_apps");
  });

  it("still rejects a malformed version header", async () => {
    const bad = await post("banana", { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} });
    expect(bad.status).toBe(400);
  });
});

describe("listed (directory) connector", () => {
  it("hides apps Papr hasn't reviewed and tells the user where they are", async () => {
    clearCatalogCache();
    const client = await connect("/mcp/listed");
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("linkedin-outreach_"))).toBe(false);
    expect(names).toContain("papr_list_apps");
    const listed = await client.callTool({ name: "papr_list_apps", arguments: {} });
    const sc = listed.structuredContent as { connector: string; apps: unknown[]; personalOnly: Array<{ title: string }>; personalConnectorUrl: string };
    expect(sc.connector).toBe("listed");
    expect(sc.apps).toHaveLength(0);
    expect(sc.personalOnly.map((a) => a.title)).toContain("LinkedIn Outreach");
    expect(sc.personalConnectorUrl).toBe(`${base}/mcp`);
    expect((listed.content as Array<{ text: string }>)[0].text).toContain("Add custom connector");
    await client.close();
  });

  it("won't open or tunnel for an unreviewed app", async () => {
    const client = await connect("/mcp/listed");
    const opened = await client.callTool({ name: "papr_open_app", arguments: { namespaceId: "ns1", slug: "linkedin-outreach" } });
    expect(opened.isError).toBeFalsy();
    expect((opened.content as Array<{ text: string }>)[0].text).toContain("personal Papr connector");
    const before = seen.length;
    const api = await client.callTool({ name: "papr_api", arguments: { namespaceId: "ns1", slug: "linkedin-outreach", method: "POST", path: "/api/db/query", body: { sql: "select 1" } } });
    expect(api.isError).toBe(true);
    expect((api.structuredContent as { status: number }).status).toBe(403);
    expect(seen.length).toBe(before); // never reached the app
    await client.close();
  });

  it("the personal connector still shows everything", async () => {
    const client = await connect("/mcp");
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("linkedin-outreach_"))).toBe(true);
    const listed = await client.callTool({ name: "papr_list_apps", arguments: {} });
    expect((listed.structuredContent as { connector: string }).connector).toBe("personal");
    await client.close();
  });

  it("serves protected-resource metadata at the listed path", async () => {
    const res = await fetch(`${base}/.well-known/oauth-protected-resource/mcp/listed`);
    expect(res.status).toBe(200);
  });
});

describe("search-first (default) and Community scope", () => {
  beforeAll(() => {
    delete process.env.PAPR_MCP_DEDICATED_APP_TOOLS;
  });
  afterAll(() => {
    process.env.PAPR_MCP_DEDICATED_APP_TOOLS = "45";
  });

  it("registers no per-app tools: the tool list is the same size whatever apps the user has", async () => {
    clearCatalogCache();
    const client = await connect("/mcp");
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("linkedin-outreach_"))).toBe(false);
    expect(names).toEqual(expect.arrayContaining(["papr_find_tools", "papr_open_app", "papr_list_apps"]));
    const listed = await client.callTool({ name: "papr_list_apps", arguments: {} });
    const sc = listed.structuredContent as { scope: string; apps: Array<{ title: string; community?: boolean }> };
    expect(sc.scope).toBe("mine");
    expect(sc.apps.map((a) => a.title)).toContain("LinkedIn Outreach");
    expect(sc.apps.some((a) => a.community)).toBe(false);
    await client.close();
  });

  it("papr_open_app opens the view papr_find_tools named", async () => {
    const client = await connect("/mcp");
    const out = await client.callTool({ name: "papr_open_app", arguments: { namespaceId: "ns1", slug: "linkedin-outreach", view: "draft" } });
    const sc = out.structuredContent as { card?: { view: string } };
    expect(sc.card?.view).toBe("draft");
    await client.close();
  });

  it("scope community opens the Discover card (same picks as papr_discover_apps); all puts the user's apps first", async () => {
    const client = await connect("/mcp");
    const c = await client.callTool({ name: "papr_list_apps", arguments: { scope: "community" } });
    const d = await client.callTool({ name: "papr_discover_apps", arguments: {} });
    const csc = c.structuredContent as { view: string; apps: Array<{ title: string }> };
    expect(csc.view).toBe("discover");
    expect(csc).toEqual(d.structuredContent);
    // The user's own LinkedIn Outreach is still listed, after the new ones.
    expect(csc.apps.map((a) => a.title)).toEqual(["Scout", "Reddit Research Agent", "LinkedIn Outreach"]);
    const all = await client.callTool({ name: "papr_list_apps", arguments: { scope: "all" } });
    const titles = (all.structuredContent as { apps: Array<{ title: string }> }).apps.map((a) => a.title);
    expect(titles.indexOf("LinkedIn Outreach")).toBeLessThan(titles.indexOf("SEO Audit"));
    await client.close();
  });

  it("the directory connector only lists reviewed Community apps", async () => {
    const client = await connect("/mcp/listed");
    const c = await client.callTool({ name: "papr_list_apps", arguments: { scope: "community" } });
    expect((c.structuredContent as { apps: unknown[] }).apps).toHaveLength(0);
    const all = await client.callTool({ name: "papr_list_apps", arguments: { scope: "all" } });
    expect((all.structuredContent as { apps: Array<{ community?: boolean }> }).apps.some((a) => a.community)).toBe(false);
    await client.close();
  });
});
