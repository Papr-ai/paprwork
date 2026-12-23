/**
 * Claude-facing MCP endpoint, mounted on the Cloud App Host at /mcp (PR 0 spike).
 *
 * Stateless Streamable HTTP: every POST builds a fresh McpServer bound to the verified
 * caller. No session map to leak across users, and it scales horizontally on Cloud Run.
 * Serves both protocol eras from one URL (SDK v2 createMcpHandler): 2026-07-28 clients
 * (per-request _meta envelope, server/discover) and 2025-era clients (initialize).
 *
 * Tools:
 *   {slug}_{view}  (model)    one per published card view (appTools.ts). Opens that card.
 *   papr_list_apps (model)    the caller's apps with cards, for discovery / beyond the tool cap.
 *   papr_open_app  (model)    open any published app by link (generic card).
 *   papr_continue_on_mac (model + app)  one-time papr:// link to pick up in the desktop app.
 *   papr_search    (model)    find an item inside the apps by meaning (searchTool.ts).
 *
 * Routes: /mcp (all the user's apps: the personal, custom connector), /mcp/listed (the
 * connector in Anthropic's directory: only apps Papr reviewed, see listing.ts) and
 * /mcp/a/{namespaceId}/{slug} (one app, for an "Add to Claude" button on that app's page).
 * Same sign-in, same audience.
 * Server instructions list the user's apps so Claude routes to them (routing.ts).
 *   papr_api       (app-only) the tunnel. Hidden from the model; only our cards call it.
 */
import { connectorAudit } from "./connectorAudit.js";
import { createHash, randomUUID } from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import { z } from "zod";
import { createMcpHandler, McpServer, ResourceTemplate, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { requireBearerAuth } from "@modelcontextprotocol/express";
import { legacyBodyWithModernHeader } from "./protocolVersion.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { callerOf, createAuth0Verifier, registerProtectedResourceMetadata, type McpCaller } from "./auth.js";
import { dispatchAppFile, dispatchTunnel, fetchPublishedCard, fetchPublishedCardsManifest, TunnelError, type TunnelMethod } from "./apiTunnel.js";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { inputSchemaToZodShape, MAX_APP_TOOLS, planAppTools, toolResultFor, appTitle, type AppToolSpec } from "./appTools.js";
import { asClaudeApp, loadClaudeCatalog, loadClaudeCatalogWithin, memoryAccessibleApps, parseCardsManifest, type CatalogDeps, type ClaudeApp, withSvgNs } from "./catalog.js";
import { loadMcpEndpointConfig, MCP_PATH, protectedResourceMetadataUrl, type McpEndpointConfig, appPublicUrl } from "./config.js";
import { renderSpikeCardHtml } from "./spikeCard.js";
import { renderAppsCardHtml } from "./appsCard.js";
import { discoverText, memoryCommunityApps, rankDiscover, signDiscover, type CommunityAppsFn } from "./discover.js";
import { appVersion, bumpAppVersion } from "./appVersion.js";
import { HandoffError, memoryHandoff, type CreateHandoff } from "./handoff.js";
import { memorySessionExchange, type McpSessionExchange } from "./session.js";
import { buildInstructions } from "./routing.js";
import { mcpClientFrom, mcpToolKind, mcpTracker, type McpTracker } from "./mcpTelemetry.js";
import { paprIcons, registerPaprIconRoutes } from "./paprIcon.js";
import { facadeIssuer, loadOAuthFacadeConfig, registerOAuthFacade, type OAuthFacadeConfig } from "./oauthFacade.js";
import { allowedIn, LISTED_SUFFIX, loadListingPolicy, personalConnectorNote, splitForConnector, type ConnectorMode, type ListingPolicy } from "./listing.js";
import { memoryAppSearch, registerSearchTool, type AppSearchFn } from "./searchTool.js";
import { memoryFindTools, registerFindToolsTool, type FindToolsFn } from "./findTools.js";
import { memoryAccountApi, registerAccountTools, type AccountApi } from "./accountTools.js";
import { memoryWorkspaceApi, registerWorkspaceTools, type WorkspaceApi } from "./workspaceTools.js";
import { loopbackTunnel, registerDataTools, type Tunnel } from "./dataTools.js";
import { memoryBuildApi, registerBuildTools, type BuildApi } from "./buildTools.js";
import { renderBuildCardHtml } from "./buildCard.js";
import { memoryCommons, registerCompanyTools } from "./companyTools.js";
import type { CommonsCall } from "../../../core/scout/companies.js";

export interface AppScope {
  namespaceId: string;
  slug: string;
}

const SCOPE_PART = /^[A-Za-z0-9_-]{1,64}$/;

/** Connector URL that shows only one app in Claude. */
export function appConnectorUrl(cfg: McpEndpointConfig, namespaceId: string, slug: string): string {
  return `${cfg.resourceUrl}/a/${encodeURIComponent(namespaceId)}/${encodeURIComponent(slug)}`;
}

/**
 * Claude caches a ui:// resource by URI (across chats and reconnects), so every URI carries
 * a version: the generic card's content hash, and each app card's publish version.
 */
/** The "Your apps" card (papr_list_apps, papr_discover_apps). Content-hashed like the open-app card. */
export const APPS_CARD_URI = `ui://papr/card/apps.${createHash("sha256").update(renderAppsCardHtml()).digest("hex").slice(0, 10)}.html`;

/** The papr_build_app card: live build that becomes the app card when published. */
export const BUILD_CARD_URI = `ui://papr/card/build.${createHash("sha256").update(renderBuildCardHtml()).digest("hex").slice(0, 10)}.html`;

export const SPIKE_CARD_URI = `ui://papr/card/open-app.${createHash("sha256").update(renderSpikeCardHtml()).digest("hex").slice(0, 10)}.html`;

/**
 * Cards may show the app's own images (App Files): published objects come from the
 * Papr CDN, private ones as short-lived GCS signed URLs from /api/files/url.
 * Images/media only — cards still make no direct network calls (connect-src stays empty).
 */
export const CARD_CSP = { resourceDomains: ["https://files.papr.ai", "https://storage.googleapis.com"] };

/**
 * The apps card also shows Community listing pictures. Memory serves those from a stable
 * /v1/cloud/apps/media/... link that redirects to a signed storage URL, so its origin is allowed too.
 */
export function appsCardCsp(memoryBaseUrl: string = getMemoryServerBaseUrl()): { resourceDomains: string[] } {
  let origin = "";
  try { origin = new URL(memoryBaseUrl).origin; } catch { /* keep the default list */ }
  return { resourceDomains: [...new Set([...CARD_CSP.resourceDomains, "https://memory.papr.ai", ...(origin.startsWith("https://") ? [origin] : [])])] };
}

/** Published card for one app view (built at publish into dist/cards/{view}.html). */
export function appCardUri(namespaceId: string, slug: string, view: string, rev?: string): string {
  const v = rev ? `@${createHash("sha256").update(rev).digest("hex").slice(0, 10)}` : "";
  return `ui://papr/app/${namespaceId}/${slug}/${view}${v}`;
}

/** Accepts the app's link on any Papr apps host (https://<host>/{namespaceId}/{slug}[/...]) or explicit ids. */
export function parseAppRef(
  input: { url?: string; namespaceId?: string; slug?: string },
  known: Array<{ namespaceId: string; slug: string }> = [],
): {
  namespaceId: string;
  slug: string;
} {
  if (input.namespaceId && input.slug) return { namespaceId: input.namespaceId, slug: input.slug };
  if (input.slug && !input.url) {
    const want = input.slug.trim().toLowerCase();
    const hits = known.filter((a) => a.slug.toLowerCase() === want);
    if (hits.length === 1) return { namespaceId: hits[0].namespaceId, slug: hits[0].slug };
  }
  if (input.url) {
    const parts = new URL(input.url).pathname.split("/").filter(Boolean);
    if (parts.length >= 2) return { namespaceId: parts[0], slug: parts[1] };
  }
  throw new TunnelError("Give the app's Papr link, or its namespaceId and slug.");
}

export const MCP_INSTRUCTIONS =
  "Papr runs the user's ongoing work. Tools come in six groups; mix them freely as the work grows.\n" +
  "1. Find (start here): papr_find_tools finds which app or job can already do a task; papr_search finds one item named loosely (a lead, a video) " +
  "so you can pass its args on; papr_find_companies / papr_enrich_companies look up companies.\n" +
  "2. Apps: Papr apps with a UI that live in Papr and can be shared. papr_list_apps (scope \"community\" for public apps), papr_discover_apps for new ones, " +
  "papr_open_app shows a live card. Cards are drawn for the user, not you: read the data yourself (Database) and never ask the user to read a card to you. " +
  "papr_build_app has Pen build or change an app (takes minutes); its card updates live, so don't poll papr_build_status.\n" +
  "3. Database: real, persistent data in Papr. papr_db_schema first, then papr_db_query (papr_db_read for private tables) and papr_run_read_action; " +
  "papr_db_write to change rows; papr_db_migrate to add tables, columns or indexes (additive only).\n" +
  "4. Automations: jobs that do the work. Python/Node scripts or agent jobs (an LLM with tools), on demand or on a schedule. " +
  "papr_list_jobs shows what each does and which inputs to pass; papr_run_job runs one, papr_job_status checks it. " +
  "papr_create_job adds one (a script or an agent prompt), papr_get_job reads its code, papr_update_job changes it.\n" +
  "5. Ask Pen: papr_ask_pen for research, the user's memory, or multi-step work no single tool covers; papr_continue_on_mac when it needs the user's Mac.\n" +
  "6. Account: who the user is, usage, credits, plan and workspaces.\n" +
  "Artifacts and sites: you draw the UI (a Claude artifact, a ChatGPT site or canvas); Papr is its backend. Database and Automations make them far more powerful: " +
  "real data that persists across chats, and jobs that fetch, enrich, research or write on a schedule, with results shown in your artifact or site. " +
  "Use an existing app's database and jobs, or add to them, and use them right away. Do small, exact steps (a table, a column, a query, a job run) " +
  "yourself with these tools; hand work that needs judgment, a Papr UI, browsing or many steps to Pen.\n" +
  "Confirm with the user before papr_build_app, papr_ask_pen, papr_db_write, papr_db_migrate, papr_create_job, papr_update_job, papr_run_job or anything that spends money.";

/** papr_open_app's reply to Claude. The card is drawn for the user only, so say how to read the data. */
export function openText(title: string, view: string | undefined, slug: string): string {
  const shown = view ? `Showing ${title} · ${view} to the user.` : `Opened ${title} from Papr.`;
  return `${shown} You can't see the card's contents. To answer about its data, read it with papr_db_schema / papr_db_query (slug "${slug}") or papr_run_read_action.`;
}

export const FIRST_RUN_NOTE =
  "Your Papr workspace is ready. Install Papr on your Mac to build apps; they show up here as cards once published.";

export interface BuildDeps {
  scope?: AppScope;
  handoff?: CreateHandoff;
  /** personal (default): every app. listed: the directory connector, reviewed apps only. */
  mode?: ConnectorMode;
  policy?: ListingPolicy;
  /** Listed mode: the user's apps that only the personal connector shows (named, never opened). */
  personalOnly?: ClaudeApp[];
  search?: AppSearchFn;
  /** Tool search across apps (memory). Without it papr_find_tools ranks the catalog by words. */
  findTools?: FindToolsFn;
  /** Account and billing tools (whoami, usage, credits, plan). */
  account?: AccountApi;
  /** List/switch the workspace this connection works in. */
  workspace?: WorkspaceApi;
  /** Data and job tools. Defaults to the loopback tunnel; null turns them off. */
  tunnel?: Tunnel | null;
  /** Usage events (connector, tool, outcome). Absent in tests. */
  track?: McpTracker;
  /** Build tools (Pen in Papr Cloud). */
  build?: BuildApi;
  /** Scout company tools (memory /v1/commons as the caller). */
  companies?: CommonsCall;
  /** Community catalog (ranked, with listing media) for papr_discover_apps and papr_list_apps scope community. */
  discover?: CommunityAppsFn;
  /** Public Community apps for papr_list_apps scope community/all (memory decides which). */
  community?: () => Promise<ClaudeApp[]>;
  /** How many dedicated {slug}_{view} tools to register. 0 = search-first (papr_find_tools → papr_open_app). */
  maxAppTools?: number;
  /** ?toolset=database: only Find + Database + Automations, for backing artifacts and sites. */
  toolset?: Toolset;
}

/**
 * Dedicated per-app tools on the main connectors. Default 0: search-first, so the tool list
 * stays the same size however many apps the user has. PAPR_MCP_DEDICATED_APP_TOOLS raises it.
 */
export function dedicatedAppToolCap(): number {
  const n = Number(process.env.PAPR_MCP_DEDICATED_APP_TOOLS ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_APP_TOOLS) : 0;
}

/** Time every tool call and report it (name, success, duration). Tool arguments are never sent. */
function instrumentTools(server: McpServer, track: McpTracker): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) => {
    const name = String(args[0]);
    const cb = args[args.length - 1] as (...a: unknown[]) => Promise<unknown>;
    args[args.length - 1] = async (...a: unknown[]) => {
      const t0 = Date.now();
      try {
        const out = (await cb(...a)) as { isError?: boolean } | undefined;
        track.toolCalled(name, !out?.isError, Date.now() - t0);
        return out;
      } catch (err) {
        track.toolCalled(name, false, Date.now() - t0);
        throw err;
      }
    };
    return register(...args);
  };
}

export type Toolset = "all" | "database";

/** The ?toolset=database view: what an artifact or site needs as its backend, nothing else. */
export const DATABASE_TOOLSET = new Set([
  "papr_find_tools", "papr_search", "papr_list_apps", "papr_whoami",
  "papr_db_schema", "papr_db_query", "papr_db_read", "papr_db_write", "papr_db_migrate", "papr_run_read_action",
  "papr_list_jobs", "papr_run_job", "papr_job_status", "papr_get_job", "papr_create_job", "papr_update_job",
]);

export const DATABASE_TOOLSET_INSTRUCTIONS =
  "Papr is the backend for the artifacts and sites you draw (a Claude artifact, a ChatGPT site or canvas): real data that persists across chats, " +
  "and automations (Python/Node or agent jobs, on demand or scheduled) that fetch, enrich, research or write, with results you show in the UI.\n" +
  "Find: papr_find_tools / papr_search / papr_list_apps to find the app whose database and jobs to use.\n" +
  "Database: papr_db_schema first, then papr_db_query / papr_db_read; papr_db_write to change rows; papr_db_migrate to add tables, columns or indexes.\n" +
  "Automations: papr_list_jobs (what each does, which inputs), papr_run_job, papr_job_status; papr_create_job / papr_get_job / papr_update_job to add or fix one.\n" +
  "Confirm with the user before papr_db_write, papr_db_migrate, papr_create_job, papr_update_job or papr_run_job.";

export function parseToolset(raw: unknown): Toolset {
  return String(Array.isArray(raw) ? raw[0] : raw ?? "").trim().toLowerCase() === "database" ? "database" : "all";
}

/** Drop every tool the toolset doesn't include, before any registers (also hides per-app tools). */
function limitToToolset(server: McpServer, keep: Set<string>): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (...args: unknown[]) =>
    keep.has(String(args[0])) ? register(...args) : undefined;
}

export function buildMcpServer(
  cfg: McpEndpointConfig,
  caller: McpCaller,
  apps: ClaudeApp[] = [],
  deps: BuildDeps = {},
): McpServer {
  const mode = deps.mode ?? "personal";
  const policy = deps.policy ?? { reviewed: new Set<string>() };
  const allowed = (ref: AppScope): boolean =>
    (!deps.scope || (ref.namespaceId === deps.scope.namespaceId && ref.slug === deps.scope.slug)) &&
    allowedIn(mode, policy, ref);
  const personalNote = personalConnectorNote(cfg.resourceUrl, (deps.personalOnly ?? []).map(appTitle));
  const notHere = (title: string): string =>
    personalConnectorNote(cfg.resourceUrl, [title]) || `${title} isn't available in this connector.`;
  const server = new McpServer(
    { name: "papr", title: "Papr", version: "0.1.0", websiteUrl: "https://papr.ai", icons: paprIcons(cfg.resourceUrl) },
    {
      instructions:
        deps.toolset === "database"
          ? DATABASE_TOOLSET_INSTRUCTIONS
          : [buildInstructions(MCP_INSTRUCTIONS, apps, appTitle), personalNote].filter(Boolean).join("\n\n"),
    },
  );
  if (deps.toolset === "database") limitToToolset(server, DATABASE_TOOLSET);

  if (deps.track) instrumentTools(server, deps.track);

  registerAppResource(server, "Your Papr apps", APPS_CARD_URI, { description: "Your Papr apps and Community picks" }, async () => ({
    contents: [{ uri: APPS_CARD_URI, mimeType: RESOURCE_MIME_TYPE, text: renderAppsCardHtml(), _meta: { ui: { csp: appsCardCsp() } } }],
  }));

  registerAppResource(server, "Papr app card", SPIKE_CARD_URI, { description: "Papr app card (spike)" }, async () => ({
    // Same CSP as app cards: papr_open_app hosts the app's own card inside this one.
    contents: [{ uri: SPIKE_CARD_URI, mimeType: RESOURCE_MIME_TYPE, text: renderSpikeCardHtml(), _meta: { ui: { csp: CARD_CSP } } }],
  }));

  // Per-app cards. PR 2 points generated per-app tools at these URIs.
  server.registerResource(
    "Papr app card",
    new ResourceTemplate("ui://papr/app/{namespaceId}/{slug}/{view}", { list: undefined }),
    { description: "A published Papr app card", mimeType: RESOURCE_MIME_TYPE },
    async (uri, vars) => {
      const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v[0] : v) ?? "";
      const ref = { namespaceId: one(vars.namespaceId), slug: one(vars.slug) };
      if (!allowed(ref)) throw new TunnelError("That app isn't available in this connector.", 404);
      const html = await fetchPublishedCard(cfg.loopbackPort, caller, ref, one(vars.view).split("@")[0]);
      if (html === null) throw new TunnelError("That card isn't published. Republish the app with Claude cards on.", 404);
      return { contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: { ui: { csp: CARD_CSP } } }] };
    },
  );

  const tools = planAppTools(apps, deps.maxAppTools ?? MAX_APP_TOOLS);
  for (const tool of tools) {
    registerAppTool(
      server,
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: z.object(inputSchemaToZodShape(tool.input, tool.requireInput)),
        // Opening a card changes nothing; actions run from the card itself.
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { resourceUri: appCardUri(tool.app.namespaceId, tool.app.slug, tool.view, tool.app.updatedAt) } },
      },
      async (args: Record<string, unknown>) => toolResultFor(tool, args, cfg.appsBaseUrl),
    );
  }

  /** The Discover card's data: every approved Community app, new ones first, with listing pictures. */
  async function discoverResult(category?: string) {
    try {
      const all = await deps.discover!();
      const shown = mode === "listed" ? all.filter((a) => allowed(a)) : all;
      const out = await signDiscover(rankDiscover(shown, [...apps, ...(deps.personalOnly ?? [])], { category }), deps.discover!.sign);
      return { content: [{ type: "text" as const, text: discoverText(out) }], structuredContent: { ...out } };
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: `Papr Community is unavailable right now (${(e as Error).message}).` }] };
    }
  }

  registerAppTool(
    server,
    "papr_list_apps",
    {
      title: "List Papr apps",
      description:
        "Show the user's Papr apps as a card (theirs and their team's, newest first): what each does, its card tools, backend actions and jobs. " +
        "scope \"community\" shows public Papr Community apps they can try (the Discover card); \"all\" lists both.",
      inputSchema: z.object({
        scope: z.enum(["mine", "community", "all"]).optional().describe("mine (default), community, or all"),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: APPS_CARD_URI } },
    },
    async (args) => {
      const scope = args.scope ?? "mine";
      // Community on its own is the Discover card: same picks, pictures and Preview/Get as papr_discover_apps.
      if (scope === "community" && deps.discover) return discoverResult();
      let community: ClaudeApp[] = [];
      if (scope !== "mine") {
        try {
          community = (deps.community ? await deps.community() : []).filter((a) => allowed(a));
        } catch (err) {
          console.warn("[mcp] community apps unavailable:", (err as Error).message.slice(0, 160));
        }
      }
      const newestFirst = [...apps].sort((x, y) => (Date.parse(y.updatedAt ?? "") || 0) - (Date.parse(x.updatedAt ?? "") || 0));
      const listedApps = scope === "community" ? community : scope === "all" ? [...newestFirst, ...community] : newestFirst;
      const rows = listedApps.map((app) => ({
        title: appTitle(app),
        summary: app.cards.summary ?? app.description ?? null,
        owner: (app.publisherUserId && app.publisherUserId === caller.userId ? "me" : "team") as "me" | "team",
        ...(app.author && app.publisherUserId !== caller.userId ? { by: app.author } : {}),
        ...(app.icon ? { icon: withSvgNs(app.icon) } : {}),
        ...(app.updatedAt ? { updatedAt: app.updatedAt } : {}),
        hasCard: Object.keys(app.cards.views).length > 0,
        url: appPublicUrl(cfg.appsBaseUrl, app.namespaceId, app.slug),
        connectorUrl: appConnectorUrl(cfg, app.namespaceId, app.slug),
        tools: tools.filter((t) => t.app === app).map((t) => t.name),
        actions: (app.actions ?? []).map((a) => a.name),
        jobs: (app.jobs ?? []).map((j) => ({ id: j.id, name: j.name, ...(j.needsDesktop ? { needsDesktop: true } : {}) })),
        ...(app.community ? { community: true, ...(app.author ? { publisher: app.author } : {}) } : {}),
      }));
      const firstRun = (caller.provisioned?.length ?? 0) > 0;
      const list = rows.length
        ? rows.map((r) =>
            `- ${r.title}${r.community ? " (Papr Community)" : ""}${r.summary ? `: ${r.summary}` : ""}\n` +
            (r.tools.length ? `  card tools: ${r.tools.join(", ")}\n` : "") +
            (r.jobs.length ? `  jobs (papr_run_job): ${r.jobs.map((j) => `${j.name} [${j.id}]`).join(", ")}\n` : "") +
            `  link (papr_open_app): ${r.url}`).join("\n")
        : scope === "community"
          ? "No Papr Community apps are available here right now."
          : firstRun
          ? FIRST_RUN_NOTE
          : personalNote
            ? ""
            : "No published Papr apps yet. Use papr_build_app to make one, or publish an app from Papr Work.";
      const text = [list, personalNote].filter(Boolean).join("\n\n");
      const personalOnly = (deps.personalOnly ?? []).map((a) => ({ title: appTitle(a), url: appPublicUrl(cfg.appsBaseUrl, a.namespaceId, a.slug) }));
      return {
        content: [{ type: "text", text }],
        structuredContent: { connector: mode, scope, apps: rows, ...(personalOnly.length ? { personalOnly, personalConnectorUrl: cfg.resourceUrl } : {}) },
      };
    },
  );

  registerAppTool(
    server,
    "papr_open_app",
    {
      title: "Open a Papr app",
      description:
        "Open a Papr app's live card in the chat: the user's own apps or Papr Community apps. Pass the app's Papr link (the url from papr_list_apps) or " +
        "namespaceId + slug (from papr_find_tools or papr_list_apps), and the view papr_find_tools named.",
      inputSchema: z.object({
        url: z.string().url().optional().describe("The app's Papr link: https://<apps host>/{namespaceId}/{slug}"),
        namespaceId: z.string().optional(),
        slug: z.string().optional(),
        view: z.string().max(80).optional().describe("Card view to open (from papr_find_tools). Default: the app's first view."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: SPIKE_CARD_URI } },
    },
    async (args) => {
      const ref = parseAppRef(args, [...apps, ...(deps.personalOnly ?? [])]);
      if (!allowed(ref)) {
        const other = deps.personalOnly?.find((a) => a.namespaceId === ref.namespaceId && a.slug === ref.slug);
        return { content: [{ type: "text", text: notHere(other ? appTitle(other) : ref.slug) }] };
      }
      const access = await dispatchTunnel(cfg.loopbackPort, caller, { ...ref, method: "GET", path: "/api/access" });
      const body = (access.body ?? {}) as { canRead?: boolean };
      if (access.status >= 400 || !body.canRead) {
        return { isError: true, content: [{ type: "text", text: "You don't have access to that Papr app." }] };
      }
      const openUrl = appPublicUrl(cfg.appsBaseUrl, ref.namespaceId, ref.slug);
      const known = apps.find((a) => a.namespaceId === ref.namespaceId && a.slug === ref.slug);
      // The app's own card when it has one, even if its tools weren't in this conversation's list.
      const cards = known?.cards ?? parseCardsManifest(await fetchPublishedCardsManifest(cfg.loopbackPort, caller, ref).catch(() => null));
      const view = cards ? (args.view && cards.views[args.view] ? args.view : Object.keys(cards.views)[0]) : undefined;
      const app = (known ?? { ...ref, cards }) as ClaudeApp;
      const title = known ? appTitle(known) : ref.slug;
      const card =
        cards && view
          ? { view, result: toolResultFor({ name: "", title: "", description: "", app, view, spec: cards.views[view] } as AppToolSpec, {}, cfg.appsBaseUrl).structuredContent }
          : undefined;
      return {
        content: [{ type: "text", text: openText(title, card ? cards!.views[view!].title ?? view : undefined, ref.slug) }],
        structuredContent: {
          ...ref,
          title,
          openUrl,
          ...(card ? { card } : {}),
          ...(cards?.app ? { fullApp: true } : {}),
          ...(known?.cards.summary ?? known?.description ? { summary: known?.cards.summary ?? known?.description } : {}),
          ...(known?.cards.examples ? { examples: known.cards.examples } : {}),
          ...(known?.author ? { publisher: known.author } : {}),
          ...(known?.icon ? { icon: withSvgNs(known.icon) } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "papr_card_html",
    {
      title: "Papr app card (cards only)",
      description: "Internal: the published card page papr_open_app hosts. Not for direct use.",
      inputSchema: z.object({ namespaceId: z.string(), slug: z.string(), view: z.string().max(80) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: SPIKE_CARD_URI, visibility: ["app"] } },
    },
    async (args) => {
      if (!allowed(args)) return { isError: true, content: [{ type: "text", text: "That app isn't available in this connector." }] };
      try {
        const html = await fetchPublishedCard(cfg.loopbackPort, caller, { namespaceId: args.namespaceId, slug: args.slug }, args.view);
        if (html === null) return { isError: true, content: [{ type: "text", text: "No card published for that view." }] };
        return { content: [{ type: "text", text: "card" }], structuredContent: { html } };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
      }
    },
  );

  registerAppTool(
    server,
    "papr_api",
    {
      title: "Papr app API (cards only)",
      description: "Internal transport for Papr cards. Not for direct use.",
      inputSchema: z.object({
        namespaceId: z.string(),
        slug: z.string(),
        method: z.enum(["GET", "POST"]),
        path: z.string().max(2200),
        body: z.unknown().optional(),
      }),
      // Card buttons can change the app's data or start its jobs (only on the user's click).
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      _meta: { ui: { resourceUri: SPIKE_CARD_URI, visibility: ["app"] } },
    },
    async (args) => {
      // Cards from apps this connector doesn't show can't reach their API through it either.
      if (!allowed(args)) {
        return { isError: true, content: [{ type: "text", text: "HTTP 403" }], structuredContent: { status: 403, body: { error: "This app isn't available in this connector." } } };
      }
      try {
        // "/api/…" is the app's API; anything else is one of the app's own files (Expand view).
        const isFile = !args.path.startsWith("/");
        if (isFile && (args.method !== "GET" || args.body !== undefined)) throw new TunnelError("App files are read-only");
        const out = isFile
          ? await dispatchAppFile(cfg.loopbackPort, caller, { namespaceId: args.namespaceId, slug: args.slug, path: args.path })
          : await dispatchTunnel(cfg.loopbackPort, caller, {
              namespaceId: args.namespaceId,
              slug: args.slug,
              method: args.method as TunnelMethod,
              path: args.path,
              body: args.body,
            });
        const contentType = "contentType" in out ? out.contentType : undefined;
        return {
          isError: out.status >= 400,
          content: [{ type: "text", text: `HTTP ${out.status}` }],
          structuredContent: { status: out.status, body: out.body, ...(contentType ? { contentType } : {}) },
        };
      } catch (err) {
        const status = err instanceof TunnelError ? err.status : 502;
        const message = err instanceof Error ? err.message : "Tunnel failed";
        return { isError: true, content: [{ type: "text", text: message }], structuredContent: { status, body: { error: message } } };
      }
    },
  );

  if (deps.discover) {
    registerAppTool(
      server,
      "papr_discover_apps",
      {
        title: "Discover Papr apps",
        description:
          "Show Papr Community apps as a card they can browse by category: new ones first, then ones they already have (marked Open). " +
          "Use when they ask what's new, what others use, or for app ideas without naming one. Optional category narrows it.",
        inputSchema: z.object({ category: z.string().max(40).optional().describe("A Community category, e.g. Sales") }),
        annotations: { readOnlyHint: true, openWorldHint: false },
        _meta: { ui: { resourceUri: APPS_CARD_URI } },
      },
      async (args) => discoverResult(args.category),
    );
  }

  registerFindToolsTool(server, { find: deps.findTools, apps, tools, appTitle, allowed });

  if (deps.search) {
    registerSearchTool(server, { search: deps.search, apps, tools, appsBaseUrl: cfg.appsBaseUrl, appTitle });
  }

  registerAppTool(
    server,
    "papr_app_version",
    {
      title: "Papr app data version (cards only)",
      description: "Internal: open cards poll this to refresh after Claude changes the app's data. Not for direct use.",
      inputSchema: z.object({ namespaceId: z.string(), slug: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: SPIKE_CARD_URI, visibility: ["app"] } },
    },
    async (args) => {
      if (!allowed(args)) return { isError: true, content: [{ type: "text", text: "That app isn't available in this connector." }] };
      const version = await appVersion(args);
      return { content: [{ type: "text", text: String(version) }], structuredContent: { version } };
    },
  );

  if (deps.account) registerAccountTools(server, caller, deps.account);
  if (deps.workspace) registerWorkspaceTools(server, deps.workspace);
  if (deps.build) {
    registerAppResource(server, "Papr build", BUILD_CARD_URI, { description: "Pen building a Papr app, live" }, async () => ({
      contents: [{ uri: BUILD_CARD_URI, mimeType: RESOURCE_MIME_TYPE, text: renderBuildCardHtml(), _meta: { ui: { csp: CARD_CSP } } }],
    }));
    registerBuildTools(server, deps.build, { cardUri: BUILD_CARD_URI });
  }
  if (deps.companies) registerCompanyTools(server, deps.companies);
  if (deps.tunnel !== null) {
    registerDataTools(server, {
      tunnel: deps.tunnel ?? loopbackTunnel(cfg.loopbackPort, caller),
      resolve: (input) => parseAppRef(input, [...apps, ...(deps.personalOnly ?? [])]),
      allowed,
      actionsOf: (ref) =>
        [...apps, ...(deps.personalOnly ?? [])].find((a) => a.namespaceId === ref.namespaceId && a.slug === ref.slug)?.actions,
      changed: (ref) => void bumpAppVersion(ref),
      appsBaseUrl: cfg.appsBaseUrl,
    });
  }

  const handoff = deps.handoff;
  if (handoff) {
    server.registerTool(
      "papr_continue_on_mac",
      {
        title: "Ask Pen · Continue on Mac",
        description:
          "Give the user a one-time link that opens Papr on their Mac, signed in, optionally at a specific app. " +
          "Use when they want to work in Papr itself or run something that needs their Mac (to build or change apps, prefer papr_build_app). The link works once, for 10 minutes.",
        inputSchema: z.object({
          namespaceId: z.string().optional(),
          slug: z.string().optional().describe("App slug, to open that app"),
          view: z.string().optional(),
        }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args) => {
        try {
          const link = await handoff(caller, {
            ...(args.namespaceId && args.slug ? { appNamespaceId: args.namespaceId, appSlug: args.slug } : {}),
            ...(args.view ? { view: args.view } : {}),
          });
          return {
            content: [{ type: "text", text: `Open Papr: ${link.url}\n(One-time link, expires in 10 minutes. Don't have Papr? https://papr.ai/download)` }],
            structuredContent: { ...link, downloadUrl: "https://papr.ai/download" },
          };
        } catch (err) {
          const message = err instanceof HandoffError ? err.message : "Couldn't create a Mac link.";
          return { isError: true, content: [{ type: "text", text: message }] };
        }
      },
    );
  }

  return server;
}

/**
 * Only listing tools or calling a per-app tool needs the catalog. Card traffic
 * (papr_api, resources/read) skips it, keeping the hot path to one loopback hop.
 */
export function requestNeedsCatalog(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => {
    const method = (m as { method?: string } | null)?.method;
    // initialize / server/discover (2026-07-28): instructions name the user's apps. Cached per user.
    if (method === "tools/list" || isOpening(method)) return true;
    if (method !== "tools/call") return false;
    const name = (m as { params?: { name?: string } }).params?.name;
    return name !== "papr_api" && name !== "papr_open_app" && name !== "papr_continue_on_mac";
  });
}

/** The connect-time request of each protocol era: 2025 initialize, 2026-07-28 server/discover. */
const isOpening = (method: string | undefined): boolean => method === "initialize" || method === "server/discover";

/**
 * Never make Claude wait on the app list: built-in tools (incl. papr_find_tools) always answer.
 * Apps published with capabilities load in one memory call (<1s), so 2.5s covers them; older
 * publishes still reading cards.json finish in the background for the next request.
 */
export function catalogBudgetMs(_body: unknown): number {
  return 2_500;
}

function isConnectNotification(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => (m as { method?: string } | null)?.method === "notifications/initialized");
}

export function defaultCatalogDeps(cfg: McpEndpointConfig, memoryBaseUrl: string): CatalogDeps {
  return {
    listAccessibleApps: memoryAccessibleApps(memoryBaseUrl),
    listCommunityApps: memoryAccessibleApps(memoryBaseUrl, fetch, "community"),
    loadCardsManifest: (caller, ref) => fetchPublishedCardsManifest(cfg.loopbackPort, caller, ref),
  };
}

async function handleMcpPost(
  cfg: McpEndpointConfig,
  catalog: CatalogDeps,
  handoff: CreateHandoff | undefined,
  searchFor: ((caller: McpCaller) => AppSearchFn) | undefined,
  accountFor: ((caller: McpCaller) => AccountApi) | undefined,
  buildFor: ((caller: McpCaller) => BuildApi) | undefined,
  findFor: ((caller: McpCaller) => FindToolsFn) | undefined,
  workspaceFor: ((token: string) => WorkspaceApi) | undefined,
  req: Request,
  res: Response,
  scope?: AppScope,
  listing: { mode: ConnectorMode; policy: ListingPolicy } = { mode: "personal", policy: { reviewed: new Set() } },
  companiesFor?: (caller: McpCaller) => CommonsCall,
  communityFor?: (caller: McpCaller) => CommunityAppsFn,
): Promise<void> {
  const auditId = randomUUID();
  res.locals.auditId = auditId;
  const caller = { ...callerOf(req.auth), auditId };
  let apps: ClaudeApp[] = [];
  // Warm on connect-time notifications (not card traffic) so tools/list finds the catalog ready.
  if (!scope && isConnectNotification(req.body)) void loadClaudeCatalog(caller, catalog).catch(() => undefined);
  if (scope || requestNeedsCatalog(req.body)) {
    try {
      const r = await loadClaudeCatalogWithin(caller, catalog, catalogBudgetMs(req.body));
      apps = r.apps;
      if (!r.complete) console.warn(`[mcp] app catalog still loading; answered with ${apps.length} cached apps`);
    } catch (err) {
      // Papr's generic tools still work if the app list is down.
      console.warn(JSON.stringify({ event: "catalog_unavailable", request_id: auditId }));
    }
  }
  if (scope) apps = apps.filter((a) => a.namespaceId === scope.namespaceId && a.slug === scope.slug);
  const { shown, personalOnly } = splitForConnector(listing.mode, listing.policy, apps);
  // memory searches every app the user can open; the listed and per-app connectors show fewer, so they rank locally.
  // Hits the listed connector can't open are dropped in papr_find_tools (allowed()).
  const findToolsFor = !scope ? findFor : undefined;
  // A per-app URL must constrain calls, not just catalog discovery. Workspace-wide
  // capabilities cannot be safely narrowed by filtering the returned app list.
  const deps: BuildDeps = scope ? { scope, ...listing } : {
    handoff, ...listing, personalOnly,
    ...(findToolsFor ? { findTools: findToolsFor(caller) } : {}),
    ...(searchFor ? { search: searchFor(caller) } : {}),
    ...(accountFor ? { account: accountFor(caller) } : {}),
    ...(buildFor ? { build: buildFor(caller) } : {}),
    ...(companiesFor ? { companies: companiesFor(caller) } : {}),
    ...(communityFor ? { discover: communityFor(caller) } : {}),
    ...(workspaceFor && req.auth?.token ? { workspace: workspaceFor(req.auth.token) } : {}),
  };
  if (catalog.listCommunityApps && !scope) {
    const list = catalog.listCommunityApps.bind(catalog);
    deps.community = async () => (await list(caller)).map(asClaudeApp);
  }
  // Per-app connector: that app's own tools. Main connectors: search-first unless configured.
  deps.maxAppTools = scope ? MAX_APP_TOOLS : dedicatedAppToolCap();
  if (!scope) deps.toolset = parseToolset(req.query?.toolset);
  const connector = scope ? "app" : listing.mode;
  const track = mcpTracker(caller.userId, mcpClientFrom(req.headers["user-agent"]), connector, auditId);
  if (isConnectNotification(req.body)) track.connected();
  const audit = connectorAudit(auditId, caller.userId, req.auth?.clientId, connector);
  deps.track = {
    connected: track.connected,
    toolCalled(name, ok, ms) {
      console.info(JSON.stringify({ ...audit, action: mcpToolKind(name), ok, duration_ms: Math.round(ms) }));
      track.toolCalled(name, ok, ms);
    },
  };
  const mismatched = legacyBodyWithModernHeader(req, req.body);
  if (mismatched) console.info(`[mcp] 2025-style request sent with protocol header ${mismatched}; serving it as ${req.headers["mcp-protocol-version"]}`);
  // One request, one handler: it classifies the era (2026-07-28 envelope vs 2025) and builds the
  // server from this factory for whichever era the request belongs to. Holds nothing afterwards.
  const handler = createMcpHandler(() => buildMcpServer(cfg, caller, shown, deps), {
    onerror: () => console.warn(JSON.stringify({ ...audit, decision: "rejected" })),
  });
  res.on("close", () => void handler.close());
  await toNodeHandler(handler)(req, res, req.body);
}

export function registerMcpRoutes(
  app: Express,
  opts: {
    port: number;
    verifier?: OAuthTokenVerifier;
    config?: McpEndpointConfig;
    catalog?: CatalogDeps;
    memoryBaseUrl?: string;
    exchange?: McpSessionExchange;
    /** null disables the Mac handoff tool. */
    handoff?: CreateHandoff | null;
    /** Apps the listed (directory) connector may show. Defaults to PAPR_MCP_LISTED_APPS. */
    listing?: ListingPolicy;
    /** null disables papr_search. */
    search?: ((caller: McpCaller) => AppSearchFn) | null;
    /** null disables the account tools. */
    account?: ((caller: McpCaller) => AccountApi) | null;
    /** null disables the build tools. */
    build?: ((caller: McpCaller) => BuildApi) | null;
    /** null disables the company tools (papr_find_companies, papr_enrich_companies). */
    companies?: ((caller: McpCaller) => CommonsCall) | null;
    /** null disables papr_discover_apps. Default: memory's Community catalog. */
    community?: ((caller: McpCaller) => CommunityAppsFn) | null;
    /** null: papr_find_tools ranks the loaded catalog by words instead of asking memory. */
    findTools?: ((caller: McpCaller) => FindToolsFn) | null;
    /** null disables the workspace tools. Default: memory, when the session exchange is on. */
    workspace?: ((token: string) => WorkspaceApi) | null;
    /** Shared-client OAuth facade. Defaults to PAPR_MCP_OAUTH_CLIENT_ID; null disables. */
    oauthFacade?: OAuthFacadeConfig | null;
  },
): McpEndpointConfig {
  const policy = opts.listing ?? loadListingPolicy();
  const cfg = opts.config ?? loadMcpEndpointConfig(opts.port);
  const memoryBaseUrl = opts.memoryBaseUrl ?? getMemoryServerBaseUrl();
  const catalog = opts.catalog ?? defaultCatalogDeps(cfg, memoryBaseUrl);
  const exchange = opts.exchange ?? (cfg.serviceKey ? memorySessionExchange(memoryBaseUrl, cfg.serviceKey) : undefined);
  if (!exchange) console.warn("[mcp] PAPR_MCP_SERVICE_KEY unset: using the Auth0 claims bridge (spike only).");
  // The handoff needs a memory-minted session; the claims bridge's Parse session works too.
  const handoff = opts.handoff === null ? undefined : (opts.handoff ?? memoryHandoff(memoryBaseUrl, fetch, cfg.appsBaseUrl, cfg.resourceUrl));
  const searchFor = opts.search === null ? undefined : (opts.search ?? ((caller: McpCaller) => memoryAppSearch(memoryBaseUrl, caller)));
  const accountFor = opts.account === null ? undefined : (opts.account ?? ((caller: McpCaller) => memoryAccountApi(memoryBaseUrl, caller)));
  const buildFor = opts.build === null ? undefined : (opts.build ?? ((caller: McpCaller) => memoryBuildApi(memoryBaseUrl, caller)));
  const companiesFor = opts.companies === null ? undefined : (opts.companies ?? ((caller: McpCaller) => memoryCommons(memoryBaseUrl, caller)));
  const communityFor = opts.community === null ? undefined : (opts.community ?? ((caller: McpCaller) => memoryCommunityApps(memoryBaseUrl, caller)));
  const findFor = opts.findTools === null ? undefined : (opts.findTools ?? ((caller: McpCaller) => memoryFindTools(memoryBaseUrl, caller)));
  // Needs memory's exchange: the choice is per connection (token), and switching re-mints its session.
  const workspaceFor =
    opts.workspace === null
      ? undefined
      : (opts.workspace ??
        (exchange && cfg.serviceKey
          ? (token: string) => memoryWorkspaceApi(memoryBaseUrl, cfg.serviceKey as string, token, () => exchange.forget?.(token))
          : undefined));
  const facade = opts.oauthFacade === null ? undefined : (opts.oauthFacade ?? loadOAuthFacadeConfig());
  if (facade) registerOAuthFacade(app, cfg, facade);
  registerProtectedResourceMetadata(app, cfg, facade ? facadeIssuer(cfg) : undefined);
  registerPaprIconRoutes(app);
  const bearer = requireBearerAuth({
    verifier: opts.verifier ?? createAuth0Verifier(cfg, exchange),
    resourceMetadataUrl: protectedResourceMetadataUrl(cfg),
  });
  app.post(MCP_PATH, bearer, (req, res, next: NextFunction) => {
    handleMcpPost(cfg, catalog, handoff, searchFor, accountFor, buildFor, findFor, workspaceFor, req, res, undefined, undefined, companiesFor, communityFor).catch(next);
  });
  app.post(`${MCP_PATH}${LISTED_SUFFIX}`, bearer, (req, res, next: NextFunction) => {
    handleMcpPost(cfg, catalog, handoff, searchFor, accountFor, buildFor, findFor, workspaceFor, req, res, undefined, { mode: "listed", policy }, companiesFor, communityFor).catch(next);
  });
  app.post(`${MCP_PATH}/a/:namespaceId/:slug`, bearer, (req, res, next: NextFunction) => {
    const { namespaceId, slug } = req.params as Record<string, string>;
    if (!SCOPE_PART.test(namespaceId) || !SCOPE_PART.test(slug)) {
      res.status(404).json({ jsonrpc: "2.0", error: { code: -32000, message: "Unknown Papr app" }, id: null });
      return;
    }
    handleMcpPost(cfg, catalog, handoff, searchFor, accountFor, buildFor, findFor, workspaceFor, req, res, { namespaceId, slug }).catch(next);
  });
  // Stateless server: no standalone SSE stream and no sessions to delete.
  const notAllowed = (_req: Request, res: Response): void => {
    res.setHeader("Allow", "POST");
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  };
  for (const p of [MCP_PATH, `${MCP_PATH}${LISTED_SUFFIX}`, `${MCP_PATH}/a/:namespaceId/:slug`]) {
    app.get(p, notAllowed);
    app.delete(p, notAllowed);
  }
  return cfg;
}
