/**
 * Resolve Papr dashboard base URLs for Electron IPC.
 *
 * Billing and team APIs normally share PAPR_PLATFORM_URL (e.g. ngrok → local
 * papr-dev-platform). Override team-only host with PAPR_TEAM_PLATFORM_URL when needed.
 */

export const PAPR_PRODUCTION_DASHBOARD_URL = "https://dashboard.papr.ai";
export const PAPR_PRODUCTION_PARSE_GRAPHQL_URL = "https://server.papr.ai/graphql";

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/$/, "");
}

export function getConfiguredPaprPlatformUrl(): string {
  return normalizeBaseUrl(process.env.PAPR_PLATFORM_URL || PAPR_PRODUCTION_DASHBOARD_URL);
}

/**
 * Parse GraphQL endpoint. PARSE_GRAPHQL_URL wins; otherwise follow PARSE_SERVER_URL (…/parse →
 * …/graphql), so a host pointed at dev Parse never sends dev sessions to production GraphQL.
 */
export function getConfiguredParseGraphqlUrl(): string {
  const explicit = process.env.PARSE_GRAPHQL_URL?.trim();
  if (explicit) return normalizeBaseUrl(explicit);
  const server = process.env.PARSE_SERVER_URL?.trim();
  if (server) return normalizeBaseUrl(server).replace(/\/parse$/, "") + "/graphql";
  return PAPR_PRODUCTION_PARSE_GRAPHQL_URL;
}

/**
 * Base URL for billing, usage metrics, and Stripe checkout (honors PAPR_PLATFORM_URL).
 */
export function getPaprBillingPlatformUrl(): string {
  return getConfiguredPaprPlatformUrl();
}

/**
 * Base URL for workspace team APIs (members, invites, roles, /people link).
 */
export function getPaprTeamPlatformUrl(): string {
  const override = process.env.PAPR_TEAM_PLATFORM_URL?.trim();
  if (override) {
    return normalizeBaseUrl(override);
  }
  return getConfiguredPaprPlatformUrl();
}
