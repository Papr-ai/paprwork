/**
 * Who billing acts for. The desktop builds this from its saved profile; the apps.papr.ai host
 * builds it from the visitor's session and their selected workspace. Nothing here reads local state.
 */
export type GraphQLRunner = (
  query: string,
  variables: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** Where a Stripe page was opened from, so Stripe returns there (dashboard billingReturn.ts). */
export type BillingSource = "desktop" | "apps";

export interface BillingContext {
  sessionToken: string;
  userId: string;
  workspaceId: string;
  organizationId: string;
  runGraphQL: GraphQLRunner;
  source: BillingSource;
}

export const PAPR_PLATFORM_URL = (
  process.env.PAPR_PLATFORM_URL || "https://dashboard.papr.ai"
).replace(/\/$/, "");

export function memoryBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.PAPR_MEMORY_SERVER_URL ??
    env.PAPR_AI_PROXY_BASE_URL?.replace(/\/v1\/ai\/?$/, "") ??
    "https://memory.papr.ai"
  ).replace(/\/$/, "");
}
