/**
 * Plan summary (credits or legacy Stripe plan) and the metered-billing toggle, for any caller
 * with a BillingContext. Desktop: src/electron/ipc/paprBilling.ts. Web: cloudAppTeamBillingRoutes.ts.
 */
import type { PaprPlanSummary } from "../types/paprBilling.js";
import {
  buildPlanWarnings,
  getPlanLimitsForTier,
  planDisplayName,
  planFeaturesForTier,
  requiresPaymentMethodForMeteredBilling,
  resolvePlanTierForBilling,
} from "../utils/paprPlanLimits.js";
import { fetchWorkspaceMembers } from "../utils/paprWorkspaceTeam.js";
import { fetchBuilders, fetchCreditUsage } from "../utils/paprCreditSeats.js";
import { buildCreditsPlanSummary, creditsRoleFromBuilders, creditsSummaryFromUsage } from "../utils/paprCreditsPlanSummary.js";
import { memoryBaseUrl, type BillingContext } from "./billingContext.js";
import {
  GET_ORGANIZATION_BILLING,
  GET_WORKSPACE_BILLING,
  UPDATE_SUBSCRIPTION_METERED_BILLING,
  ensureDeveloperStripeSubscription,
  fetchParseSubscriptionLabels,
  fetchUsageMetrics,
  formatStripeTrialEnd,
  parseWorkspaceSubscription,
} from "./billingSubscription.js";

export { requiresPaymentMethodForMeteredBilling };

export async function resolveWorkspaceRole(
  sessionToken: string,
  workspaceId: string,
  userId: string,
): Promise<string> {
  const members = await fetchWorkspaceMembers(sessionToken, workspaceId);
  const self = members.find((member) => member.user.objectId === userId);
  return self?.user.role ?? "member";
}

/**
 * Short-lived cache for the read-only plan summary.
 *
 * Every profile load asks for this, and building it costs two Parse queries plus
 * two dashboard.papr.ai calls (Stripe subscription + usage metrics). Plans do not
 * change second to second, so a brief cache removes almost all of that traffic
 * without the UI ever looking stale. Billing mutations invalidate it explicitly.
 */
const PLAN_SUMMARY_TTL_MS = 60_000;
const PLAN_SUMMARY_MAX_ENTRIES = 500;

const planSummaryCache = new Map<string, { expiresAt: number; summary: PaprPlanSummary }>();
const planSummaryInFlight = new Map<string, Promise<PaprPlanSummary>>();

const cacheKey = (ctx: BillingContext) => `${ctx.userId}:${ctx.workspaceId}:${ctx.organizationId}`;

/** Drop the cached summary for one caller, or everyone (desktop: there is only one). */
export function invalidatePlanSummaryCache(ctx?: BillingContext): void {
  if (ctx) planSummaryCache.delete(cacheKey(ctx));
  else planSummaryCache.clear();
}

/** Plan summary for read paths: cached, and concurrent callers share one build. */
export async function getPlanSummaryCached(
  ctx: BillingContext,
  options?: { force?: boolean },
): Promise<PaprPlanSummary> {
  const key = cacheKey(ctx);
  const hit = planSummaryCache.get(key);
  if (!options?.force && hit && hit.expiresAt > Date.now()) return hit.summary;
  const pending = planSummaryInFlight.get(key);
  if (pending) return pending;

  const promise = buildPlanSummary(ctx)
    .then((summary) => {
      if (planSummaryCache.size >= PLAN_SUMMARY_MAX_ENTRIES) planSummaryCache.clear();
      planSummaryCache.set(key, { expiresAt: Date.now() + PLAN_SUMMARY_TTL_MS, summary });
      return summary;
    })
    .finally(() => planSummaryInFlight.delete(key));
  planSummaryInFlight.set(key, promise);
  return promise;
}

export async function buildPlanSummary(ctx: BillingContext): Promise<PaprPlanSummary> {

  // Paprwork profile is the source of truth for active workspace/namespace (desktop may
  // differ from Parse isSelectedWorkspaceFollower when the user switches namespace locally).
  const workspaceId = ctx.workspaceId;
  const organizationId = ctx.organizationId;

  const [workspaceBillingData, organizationBillingData] = await Promise.all([
    ctx.runGraphQL(GET_WORKSPACE_BILLING, { workspaceId }),
    ctx.runGraphQL(GET_ORGANIZATION_BILLING, { organizationId }),
  ]);

  const workspaceRecord = workspaceBillingData.workSpace as
    | {
        objectId?: string;
        subscription?: unknown;
        organization?: {
          objectId?: string;
          name?: string;
          plan_tier?: string;
        };
      }
    | undefined;

  const organizationRecord = organizationBillingData.organization as
    | {
        objectId?: string;
        name?: string;
        plan_tier?: string;
        workspace?: {
          objectId?: string;
          subscription?: unknown;
        };
      }
    | undefined;

  const workspaceSubscription = parseWorkspaceSubscription(workspaceRecord?.subscription);
  const orgLinkedSubscription = parseWorkspaceSubscription(
    organizationRecord?.workspace?.subscription,
  );
  const subscription = workspaceSubscription ?? orgLinkedSubscription;

  const activeOrgPlanTier = organizationRecord?.plan_tier;
  const workspaceOrgPlanTier = workspaceRecord?.organization?.plan_tier;

  const stripeCustomerId = subscription?.stripeCustomerId;

  console.log("[PaprBilling] Active billing context:", {
    workspaceId,
    organizationId,
    activeOrgPlanTier,
    workspaceOrgPlanTier,
    stripeCustomerId: stripeCustomerId ? `${stripeCustomerId.slice(0, 12)}…` : null,
  });

  // Credits orgs: memory is the source of truth. Skip the legacy dashboard metrics and
  // never lazily create a Developer subscription for them.
  const creditsView = await fetchCreditUsage(memoryBaseUrl(), ctx.sessionToken).catch((err) => {
    console.warn("[PaprBilling] credits usage lookup failed; using legacy plan summary:", err);
    return null;
  });
  const credits = creditsSummaryFromUsage(creditsView);
  if (credits) {
    const creditsRole = await resolveWorkspaceRole(ctx.sessionToken, workspaceId, ctx.userId)
      .catch(() => "member");
    // Memory decides who is an org owner/admin for credits orgs. The Parse workspace role can
    // be missing (member list Forbidden), so ask memory when Parse says "member":
    // /builders answers only for owners and admins, and its rows carry each user's roles.
    const role = creditsRole === "owner" || creditsRole === "admin"
      ? creditsRole
      : await fetchBuilders(memoryBaseUrl(), ctx.sessionToken)
        .then((view) => creditsRoleFromBuilders(view, ctx.userId), () => null);
    return buildCreditsPlanSummary({
      credits,
      isWorkspaceOwner: role === "owner",
      isWorkspaceAdmin: role === "owner" || role === "admin",
      stripeCustomerId,
    });
  }

  const usageMetricsResult = await fetchUsageMetrics(
    ctx.sessionToken,
    workspaceId,
    organizationId,
  );

  let stripeSubscription = usageMetricsResult.subscriptionFromMetrics;

  const role = await resolveWorkspaceRole(
    ctx.sessionToken,
    workspaceId,
    ctx.userId,
  );
  const isWorkspaceOwner = role === "owner";
  const isWorkspaceAdmin = role === "admin" || isWorkspaceOwner;

  // Lazy repair: Paprwork Auth0 login provisions Parse but not Stripe (web onboarding does).
  if (
    isWorkspaceOwner &&
    !stripeSubscription?.status &&
    stripeCustomerId
  ) {
    const ensureResult = await ensureDeveloperStripeSubscription({
      sessionToken: ctx.sessionToken,
      workspaceId,
      organizationId,
    });
    if (ensureResult?.subscription?.status) {
      stripeSubscription = ensureResult.subscription;
    } else if (ensureResult?.created || ensureResult?.alreadyActive) {
      const refreshedMetrics = await fetchUsageMetrics(
        ctx.sessionToken,
        workspaceId,
        organizationId,
      );
      stripeSubscription =
        refreshedMetrics.subscriptionFromMetrics ?? stripeSubscription;
    }
  }

  // Stripe subscription comes from usage/metrics (same dashboard route + getSubscriptionInfo).

  if (!stripeSubscription?.status) {
    console.warn(
      "[PaprBilling] Usage metrics returned no Stripe subscription status — " +
        "treating workspace as without active billing (Parse subscription.status is ignored)",
      { workspaceId, organizationId, stripeCustomerId: stripeCustomerId ?? null },
    );
  }

  const parseSubscriptionLabels = stripeCustomerId
    ? await fetchParseSubscriptionLabels(ctx.runGraphQL, stripeCustomerId)
    : [];

  const usage = usageMetricsResult.usage;

  const isTrialPeriod = stripeSubscription?.status === "trialing";
  const planTier = resolvePlanTierForBilling({
    stripeStatus: stripeSubscription?.status,
    stripePlanNickname: stripeSubscription?.planNickname,
    fallbackLabels: [
      activeOrgPlanTier,
      workspaceOrgPlanTier,
      subscription?.tier,
      usageMetricsResult.parseTierFromMetrics,
      subscription?.productName,
      subscription?.planName,
      subscription?.plan?.nickname,
      subscription?.plan?.name,
      ...parseSubscriptionLabels,
    ],
  });
  const limitsTier = isTrialPeriod ? "developer" : planTier;
  const limits = getPlanLimitsForTier(limitsTier);

  const isMeteredBillingOn =
    subscription?.isMeteredBillingOn ??
    usageMetricsResult.isMeteredBillingOnFromMetrics ??
    false;

  const hasPaymentMethod = usageMetricsResult.hasPaymentMethodFromMetrics;

  return {
    planName: planDisplayName(planTier),
    planTier,
    planFeatures: planFeaturesForTier(planTier),
    subscriptionStatus: stripeSubscription?.status,
    trialEnd:
      formatStripeTrialEnd(stripeSubscription?.trialEnd) ??
      subscription?.trialEnd ??
      null,
    isTrialPeriod,
    cancelAtPeriodEnd: stripeSubscription?.cancelAtPeriodEnd ?? false,
    isWorkspaceOwner,
    isWorkspaceAdmin,
    canManageBilling: isWorkspaceOwner,
    stripeCustomerId,
    hasPaymentMethod,
    subscriptionObjectId: subscription?.objectId,
    isMeteredBillingOn,
    usage,
    limits,
    warnings: buildPlanWarnings(usage, limits, { isMeteredBillingOn }),
  };
}

export function buildMeteredBillingMutationVariables(
  subscriptionObjectId: string,
  enabled: boolean,
): {
  input: {
    id: string;
    fields: { isMeteredBillingOn: boolean };
  };
} {
  return {
    input: {
      id: subscriptionObjectId,
      fields: { isMeteredBillingOn: enabled },
    },
  };
}

/** Same Parse mutation as dashboard Settings → metered billing toggle. */
export async function setSubscriptionMeteredBilling(
  ctx: BillingContext,
  enabled: boolean,
): Promise<{ enabled: boolean }> {
  const summary = await buildPlanSummary(ctx);
  if (!summary.canManageBilling) {
    throw new Error("Only the workspace owner can change metered billing.");
  }
  if (!summary.subscriptionObjectId) {
    throw new Error("No active subscription found for this workspace.");
  }
  if (enabled) {
    const status = summary.subscriptionStatus;
    if (status !== "active" && status !== "trialing") {
      throw new Error(
        "Metered billing requires an active or trialing subscription.",
      );
    }
    if (requiresPaymentMethodForMeteredBilling(summary)) {
      throw new Error(
        "Add a payment method before enabling metered billing on the Builder plan.",
      );
    }
  }

  await ctx.runGraphQL(
    UPDATE_SUBSCRIPTION_METERED_BILLING,
    buildMeteredBillingMutationVariables(summary.subscriptionObjectId, enabled),
  );

  invalidatePlanSummaryCache(ctx);
  return { enabled };
}
