/**
 * Subscription + usage reads for the plan summary (Parse workspace subscription, dashboard
 * usage metrics) and the lazy Developer-subscription repair. Shared by desktop and apps.papr.ai.
 */
import type { PaprStripeSubscriptionInfo, PaprUsageSnapshot } from "../types/paprBilling.js";
import { fetchCreditUsage } from "../utils/paprCreditSeats.js";
import { creditsSummaryFromUsage } from "../utils/paprCreditsPlanSummary.js";
import { PAPR_PLATFORM_URL, memoryBaseUrl, type GraphQLRunner } from "./billingContext.js";

interface UsageMetricsResponse {
  organization?: {
    memoriesCount?: number;
    /** Papr Memory bytes only — App Files are counted separately. */
    storageCount?: number;
    /** App Files bytes (recordings, uploads) sharing the same plan limit. */
    appStorageCount?: number;
  };
  currentMonth?: {
    totalInteractions?: number;
  };
  subscription?: {
    status?: string;
    planNickname?: string | null;
    planId?: string | null;
    trialEnd?: number | null;
    cancelAtPeriodEnd?: boolean;
    isActive?: boolean;
    parseTier?: string | null;
    isMeteredBillingOn?: boolean;
    hasPaymentMethod?: boolean;
  } | null;
}

export interface UsageMetricsResult {
  usage: PaprUsageSnapshot;
  subscriptionFromMetrics: PaprStripeSubscriptionInfo | null;
  parseTierFromMetrics?: string | null;
  isMeteredBillingOnFromMetrics?: boolean;
  hasPaymentMethodFromMetrics?: boolean;
}

/** Parse `workspace.subscription` Object scalar from Parse GraphQL. */
export interface WorkspaceSubscriptionRecord {
  objectId?: string;
  tier?: string;
  stripeCustomerId?: string;
  status?: string;
  trialEnd?: string | null;
  isMeteredBillingOn?: boolean;
  productName?: string;
  planName?: string;
  plan?: {
    nickname?: string;
    name?: string;
  };
}

function readStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function parseWorkspaceSubscription(
  value: unknown,
): WorkspaceSubscriptionRecord | undefined {
  if (typeof value === "string") {
    try {
      return parseWorkspaceSubscription(JSON.parse(value));
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const plan =
    record.plan && typeof record.plan === "object" && !Array.isArray(record.plan)
      ? (record.plan as Record<string, unknown>)
      : undefined;

  return {
    objectId: readStringField(record, "objectId"),
    tier: readStringField(record, "tier"),
    stripeCustomerId: readStringField(record, "stripeCustomerId"),
    status: readStringField(record, "status"),
    trialEnd:
      typeof record.trialEnd === "string" || record.trialEnd === null
        ? record.trialEnd
        : undefined,
    isMeteredBillingOn:
      typeof record.isMeteredBillingOn === "boolean"
        ? record.isMeteredBillingOn
        : undefined,
    productName: readStringField(record, "productName"),
    planName: readStringField(record, "planName"),
    plan: plan
      ? {
          nickname: readStringField(plan, "nickname"),
          name: readStringField(plan, "name"),
        }
      : undefined,
  };
}

const GET_PARSE_SUBSCRIPTIONS = `
  query GetParseSubscriptions($stripeCustomerId: String!) {
    subscriptions(where: { stripeCustomerId: { equalTo: $stripeCustomerId } }) {
      edges {
        node
      }
    }
  }
`;

function parseParseSubscriptionNode(node: unknown): WorkspaceSubscriptionRecord | undefined {
  if (!node) return undefined;
  if (typeof node === "string") {
    try {
      return parseWorkspaceSubscription(JSON.parse(node));
    } catch {
      return undefined;
    }
  }
  if (typeof node === "object" && !Array.isArray(node)) {
    return parseWorkspaceSubscription(node);
  }
  return undefined;
}

export async function fetchParseSubscriptionLabels(
  runGraphQL: GraphQLRunner,
  stripeCustomerId: string,
): Promise<string[]> {
  try {
    const data = await runGraphQL(GET_PARSE_SUBSCRIPTIONS, { stripeCustomerId });
    const edges = (data.subscriptions as { edges?: Array<{ node?: unknown }> } | undefined)
      ?.edges;
    const labels: string[] = [];
    for (const edge of edges ?? []) {
      const parsed = parseParseSubscriptionNode(edge.node);
      if (!parsed) continue;
      if (parsed.tier) labels.push(parsed.tier);
      if (parsed.productName) labels.push(parsed.productName);
      if (parsed.planName) labels.push(parsed.planName);
      if (parsed.plan?.nickname) labels.push(parsed.plan.nickname);
      if (parsed.plan?.name) labels.push(parsed.plan.name);
    }
    return labels;
  } catch (error) {
    console.warn("[PaprBilling] Parse subscription lookup failed:", error);
    return [];
  }
}

export const GET_WORKSPACE_BILLING = `
  query GetWorkspaceBilling($workspaceId: ID!) {
    workSpace(id: $workspaceId) {
      objectId
      workspace_name
      subscription
      organization {
        objectId
        name
        plan_tier
      }
    }
  }
`;

export const GET_ORGANIZATION_BILLING = `
  query GetOrganizationBilling($organizationId: ID!) {
    organization(id: $organizationId) {
      objectId
      name
      plan_tier
      workspace {
        objectId
        subscription
      }
    }
  }
`;

export const UPDATE_SUBSCRIPTION_METERED_BILLING = `
  mutation UpdateSubscription($input: UpdateSubscriptionInput!) {
    updateSubscription(input: $input) {
      subscription
    }
  }
`;

export function formatStripeTrialEnd(trialEnd?: number | null): string | null {
  if (!trialEnd) return null;
  return new Date(trialEnd * 1000).toISOString();
}

export async function fetchUsageMetrics(
  sessionToken: string,
  workspaceId: string,
  organizationId: string,
): Promise<UsageMetricsResult> {
  const url = new URL(`${PAPR_PLATFORM_URL}/api/v1/usage/metrics`);
  url.searchParams.set("workspaceId", workspaceId);
  url.searchParams.set("organizationId", organizationId);

  const response = await fetch(url.toString(), {
    headers: {
      "X-Parse-Session-Token": sessionToken,
    },
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `Failed to load usage (${response.status})`);
  }

  const metrics = (await response.json()) as UsageMetricsResponse;
  const subscriptionFromMetrics = metrics.subscription
    ? {
        status: metrics.subscription.status,
        planNickname: metrics.subscription.planNickname ?? null,
        planId: metrics.subscription.planId ?? null,
        trialEnd: metrics.subscription.trialEnd ?? null,
        cancelAtPeriodEnd: metrics.subscription.cancelAtPeriodEnd ?? false,
        isActive: metrics.subscription.isActive ?? false,
      }
    : null;

  const memoryStorageBytes = metrics.organization?.storageCount ?? 0;
  const appStorageBytes = metrics.organization?.appStorageCount ?? 0;

  return {
    usage: {
      memoriesCount: metrics.organization?.memoriesCount ?? 0,
      // One plan allowance, two consumers. Showing Memory alone made uploaded
      // recordings invisible in Settings even though they use the same quota.
      storageCount: memoryStorageBytes + appStorageBytes,
      memoryStorageCount: memoryStorageBytes,
      appStorageCount: appStorageBytes,
      miniInteractionCount: metrics.currentMonth?.totalInteractions ?? 0,
    },
    subscriptionFromMetrics,
    parseTierFromMetrics: metrics.subscription?.parseTier ?? null,
    isMeteredBillingOnFromMetrics: metrics.subscription?.isMeteredBillingOn,
    hasPaymentMethodFromMetrics: metrics.subscription?.hasPaymentMethod,
  };
}

export interface EnsureDeveloperSubscriptionResponse {
  created: boolean;
  alreadyActive: boolean;
  subscription: PaprStripeSubscriptionInfo | null;
}

/**
 * Calls dashboard ensure-developer-subscription API (mirrors web onboarding).
 * Non-throwing — login and plan summary should continue if billing setup fails.
 */
/** True when memory bills this caller's org in credits. Lookup failure = false (legacy path). */
export async function isCreditsBillingOrg(sessionToken: string): Promise<boolean> {
  try {
    return creditsSummaryFromUsage(await fetchCreditUsage(memoryBaseUrl(), sessionToken)) !== null;
  } catch {
    return false;
  }
}

export async function ensureDeveloperStripeSubscription(input: {
  sessionToken: string;
  workspaceId: string;
  organizationId: string;
}): Promise<EnsureDeveloperSubscriptionResponse | null> {
  const url = `${PAPR_PLATFORM_URL}/api/v1/billing/ensure-developer-subscription`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Parse-Session-Token": input.sessionToken,
      },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        organizationId: input.organizationId,
      }),
    });

    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
      created?: boolean;
      alreadyActive?: boolean;
      subscription?: {
        status?: string;
        planNickname?: string | null;
        planId?: string | null;
        trialEnd?: number | null;
        cancelAtPeriodEnd?: boolean;
        isActive?: boolean;
      } | null;
    };

    if (!response.ok) {
      console.warn(
        "[PaprBilling] ensure-developer-subscription failed:",
        body.error || response.status,
      );
      return null;
    }

    const subscription = body.subscription
      ? {
          status: body.subscription.status,
          planNickname: body.subscription.planNickname ?? null,
          planId: body.subscription.planId ?? null,
          trialEnd: body.subscription.trialEnd ?? null,
          cancelAtPeriodEnd: body.subscription.cancelAtPeriodEnd ?? false,
          isActive: body.subscription.isActive ?? false,
        }
      : null;

    console.log("[PaprBilling] ensure-developer-subscription:", {
      created: body.created ?? false,
      alreadyActive: body.alreadyActive ?? false,
      status: subscription?.status ?? null,
    });

    return {
      created: body.created ?? false,
      alreadyActive: body.alreadyActive ?? false,
      subscription,
    };
  } catch (error) {
    console.warn(
      "[PaprBilling] ensure-developer-subscription error:",
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}
