/**
 * The Papr MCP server, in-process, for apps.papr.ai's own chat (/chat).
 *
 * Same server Claude connects to (buildMcpServer), bound to the signed-in visitor and wired to an
 * MCP client over an in-memory transport. So the web chat has exactly the connector's tools and
 * cards, with no second tool layer to keep in sync. Built per request, like the HTTP endpoint.
 */
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import type { McpCaller } from "./auth.js";
import { asClaudeApp, loadClaudeCatalogWithin, type ClaudeApp } from "./catalog.js";
import { loadMcpEndpointConfig } from "./config.js";
import { memoryHandoff } from "./handoff.js";
import { memoryAppSearch } from "./searchTool.js";
import { memoryFindTools } from "./findTools.js";
import { memoryAccountApi } from "./accountTools.js";
import { memoryBuildApi } from "./buildTools.js";
import { memoryCommons } from "./companyTools.js";
import { memoryCommunityApps } from "./discover.js";
import { buildMcpServer, dedicatedAppToolCap, defaultCatalogDeps, type BuildDeps } from "./server.js";

/** The host's own port: the data tools reach /api through it (loopback), as the endpoint does. */
export function hostPort(env: NodeJS.ProcessEnv = process.env): number {
  return Number(env.PORT ?? env.CLOUD_APP_HOST_PORT ?? 8787);
}

export interface InProcessMcp {
  client: Client;
  close(): Promise<void>;
}

export async function openInProcessMcp(
  caller: McpCaller,
  opts: { port?: number; memoryBaseUrl?: string; catalogBudgetMs?: number } = {},
): Promise<InProcessMcp> {
  const memoryBaseUrl = opts.memoryBaseUrl ?? getMemoryServerBaseUrl();
  const cfg = loadMcpEndpointConfig(opts.port ?? hostPort());
  const catalog = defaultCatalogDeps(cfg, memoryBaseUrl);
  let apps: ClaudeApp[] = [];
  try {
    apps = (await loadClaudeCatalogWithin(caller, catalog, opts.catalogBudgetMs ?? 4_000)).apps;
  } catch (err) {
    console.warn("[web-chat] app catalog unavailable:", (err as Error).message.slice(0, 160));
  }
  const listCommunity = catalog.listCommunityApps?.bind(catalog);
  const deps: BuildDeps = {
    handoff: memoryHandoff(memoryBaseUrl, fetch, cfg.appsBaseUrl, cfg.resourceUrl),
    search: memoryAppSearch(memoryBaseUrl, caller),
    findTools: memoryFindTools(memoryBaseUrl, caller),
    account: memoryAccountApi(memoryBaseUrl, caller),
    build: memoryBuildApi(memoryBaseUrl, caller),
    companies: memoryCommons(memoryBaseUrl, caller),
    discover: memoryCommunityApps(memoryBaseUrl, caller),
    ...(listCommunity ? { community: async () => (await listCommunity(caller)).map(asClaudeApp) } : {}),
    maxAppTools: dedicatedAppToolCap(),
  };
  const server = buildMcpServer(cfg, caller, apps, deps);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "papr-web-chat", version: "1.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}
