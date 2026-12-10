/**
 * Config for the agent-facing MCP endpoint (Claude, ChatGPT, others) mounted on the Cloud App Host.
 *
 * The endpoint is an OAuth 2.1 protected resource (MCP auth spec, RFC 9728):
 * The agent discovers Auth0 from our protected-resource metadata, signs the user in,
 * and sends an Auth0 access token whose audience is this resource.
 */
import { normalizeAuth0Domain } from "../../../core/utils/paprAuth0Pkce.js";

export interface McpEndpointConfig {
  /** Canonical resource URL agents connect to, e.g. https://mcp.papr.ai/mcp. */
  resourceUrl: string;
  /** Auth0 issuer, e.g. https://papr.auth0.com/ (trailing slash, as Auth0 issues it). */
  issuer: string;
  /** Access-token audience. Auth0 API identifier registered for the MCP resource. */
  audience: string;
  /** Public base for "Open in Papr" links: this environment's app host (see appsPublicUrl). */
  appsBaseUrl: string;
  /** Port this process listens on; the api tunnel dispatches to it over loopback. */
  loopbackPort: number;
  /** Shared secret for memory's /v1/cloud/mcp/session. Unset → claims bridge (spike only). */
  serviceKey?: string;
}

export const MCP_PATH = "/mcp";

/**
 * Where this environment's Papr apps live: the one place connector links are based on.
 * PAPR_CLOUD_APPS_PUBLIC_URL, else the App Host's own PAPR_CLOUD_APP_PUBLIC_URL, else the host
 * that serves this /mcp (dev serves both from one host), else apps.papr.ai.
 */
export function appsPublicUrl(env: NodeJS.ProcessEnv = process.env): string {
  const pick = env.PAPR_CLOUD_APPS_PUBLIC_URL?.trim() || env.PAPR_CLOUD_APP_PUBLIC_URL?.trim();
  if (pick) return pick.replace(/\/$/, "");
  const res = env.PAPR_MCP_RESOURCE_URL?.trim();
  if (res) {
    try {
      const o = new URL(res).origin;
      if (!/^https:\/\/mcp\.papr\.ai$/.test(o)) return o;
    } catch { /* fall through */ }
  }
  return "https://apps.papr.ai";
}

/** A published app's link. `appHost` is the hook for a per-app custom domain later. */
export function appPublicUrl(base: string, namespaceId: string, slug: string, appHost?: string): string {
  return appHost ? appHost.replace(/\/$/, "") : `${base.replace(/\/$/, "")}/${namespaceId}/${slug}`;
}

export function loadMcpEndpointConfig(loopbackPort: number): McpEndpointConfig {
  const domain = normalizeAuth0Domain(process.env.AUTH0_DOMAIN || "papr.auth0.com");
  const resourceUrl = (process.env.PAPR_MCP_RESOURCE_URL || "https://mcp.papr.ai/mcp").replace(/\/$/, "");
  return {
    resourceUrl,
    issuer: `https://${domain}/`,
    audience: process.env.PAPR_MCP_AUDIENCE || resourceUrl,
    appsBaseUrl: appsPublicUrl(),
    loopbackPort,
    serviceKey: process.env.PAPR_MCP_SERVICE_KEY?.trim() || undefined,
  };
}

/** RFC 9728 path-suffixed metadata URL: /.well-known/oauth-protected-resource/mcp */
export function protectedResourceMetadataUrl(cfg: McpEndpointConfig): string {
  const u = new URL(cfg.resourceUrl);
  return `${u.origin}/.well-known/oauth-protected-resource${u.pathname}`;
}

export function isMcpEndpointEnabled(): boolean {
  return process.env.PAPR_MCP_ENABLED === "1" || process.env.PAPR_MCP_ENABLED === "true";
}
