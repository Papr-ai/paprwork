/**
 * Papr plan, usage, and billing IPC. The billing logic is in src/core/billing (shared with
 * apps.papr.ai Settings); this file supplies the desktop profile and opens Stripe pages.
 */

import { ipcMain, shell } from "electron";
import type { SettingsStorage } from "../../core/storage/index.js";
import type { PaprBillingCycle, PaprCheckoutTier, PaprPlanSummary } from "../../core/types/paprBilling.js";
import { PAPR_CHECKOUT_PRICE_IDS } from "../../core/types/paprBilling.js";
import {
  isCreditPlanId,
  isSelfServeExpertBuild,
  type PaprCreditPlanId,
  type PaprExpertBuildSize,
  type PaprPlanTrack,
} from "../../core/types/paprCreditPlans.js";
import { countSeatHolders, fetchWorkspaceMembers } from "../../core/utils/paprWorkspaceTeam.js";
import { hasPaidCreditsPlan, planSwitchMessage } from "../../core/utils/paprPlanSwitch.js";
import { PAPR_USAGE_URL } from "../../core/utils/paprQuota.js";
import {
  decideMemberRequest,
  fetchBuilders,
  requestMember,
  setBuilder,
  setMemberCap,
  setMemberPolicy,
  type MemberPolicy,
  type MemberRequestKind,
} from "../../core/utils/paprCreditSeats.js";
import { memoryBaseUrl, type BillingContext, type GraphQLRunner } from "../../core/billing/billingContext.js";
import { ensureDeveloperStripeSubscription } from "../../core/billing/billingSubscription.js";
import {
  buildPlanSummary,
  getPlanSummaryCached,
  invalidatePlanSummaryCache,
  setSubscriptionMeteredBilling,
} from "../../core/billing/planSummary.js";
import { createCheckoutUrl, createCreditsCheckoutUrl, createCustomerPortalUrl } from "../../core/billing/billingCheckout.js";

export {
  ensureDeveloperStripeSubscription,
  isCreditsBillingOrg,
  type EnsureDeveloperSubscriptionResponse,
} from "../../core/billing/billingSubscription.js";
export {
  buildMeteredBillingMutationVariables,
  buildPlanSummary,
  invalidatePlanSummaryCache,
  requiresPaymentMethodForMeteredBilling,
} from "../../core/billing/planSummary.js";

function requireLoggedInProfile(settingsStorage: SettingsStorage) {
  const profile = settingsStorage.getPaprProfile();
  if (!profile?.sessionToken || !profile.userId) {
    throw new Error("Connect your Papr account in Settings to manage billing.");
  }
  if (!profile.workspaceId || !profile.organizationId) {
    throw new Error("Workspace context is missing. Switch organization and try again.");
  }
  return profile;
}

function persistPlanSummaryToProfile(
  settingsStorage: SettingsStorage,
  summary: PaprPlanSummary,
): void {
  const profile = settingsStorage.getPaprProfile();
  if (!profile) {
    return;
  }
  const nextProfile = { ...profile, planName: summary.planName };
  if (summary.subscriptionStatus !== profile.subscriptionStatus) {
    nextProfile.subscriptionStatus = summary.subscriptionStatus;
  }
  if (
    nextProfile.planName !== profile.planName ||
    nextProfile.subscriptionStatus !== profile.subscriptionStatus
  ) {
    settingsStorage.setPaprProfile(nextProfile);
  }
}

export function registerPaprBillingHandlers(deps: {
  settingsStorage: SettingsStorage;
  runGraphQLWithRefresh: GraphQLRunner;
}): void {
  const ctx = (): BillingContext => {
    const profile = requireLoggedInProfile(deps.settingsStorage);
    return {
      sessionToken: profile.sessionToken!,
      userId: profile.userId,
      workspaceId: profile.workspaceId!,
      organizationId: profile.organizationId!,
      runGraphQL: deps.runGraphQLWithRefresh,
      source: "desktop",
    };
  };

  ipcMain.handle(
    "papr:get-plan-summary",
    async (_event, options?: { force?: boolean }) => {
    try {
      if (options?.force) {
        invalidatePlanSummaryCache();
      }
      const summary = await getPlanSummaryCached(ctx(), options);
      persistPlanSummaryToProfile(deps.settingsStorage, summary);
      return { success: true, summary };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to load plan summary",
      };
    }
    },
  );

  ipcMain.handle(
    "papr:open-billing-portal",
    async (
      _event,
      input?:
        | "billing"
        | "subscriptions"
        | "invoices"
        | { section?: "billing" | "subscriptions" | "invoices"; stripeCustomerId?: string },
    ) => {
      try {
        const section = typeof input === "string" ? input : input?.section;
        const knownCustomerId =
          typeof input === "object" && input?.stripeCustomerId
            ? input.stripeCustomerId
            : undefined;

        const summary = await getPlanSummaryCached(ctx());
        if (!summary.canManageBilling) {
          throw new Error("Only the workspace owner can manage billing.");
        }

        const stripeCustomerId = knownCustomerId ?? summary.stripeCustomerId;
        if (!stripeCustomerId) {
          throw new Error("No billing account found. Upgrade your plan first.");
        }
        const baseUrl = await createCustomerPortalUrl(stripeCustomerId, "desktop");
        const url = section ? `${baseUrl}#${section}` : baseUrl;
        await shell.openExternal(url);
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to open billing portal",
        };
      }
    },
  );

  ipcMain.handle("papr:open-usage-dashboard", async () => {
    await shell.openExternal(PAPR_USAGE_URL);
    return { success: true };
  });

  ipcMain.handle(
    "papr:start-checkout",
    async (
      _event,
      input: { tier: PaprCheckoutTier; billingCycle: PaprBillingCycle },
    ) => {
      try {
        const summary = await buildPlanSummary(ctx());
        if (!summary.canManageBilling) {
          throw new Error("Only the workspace owner can change plans.");
        }
        if (!summary.stripeCustomerId) {
          throw new Error("No Stripe customer found for this workspace.");
        }

        const profile = requireLoggedInProfile(deps.settingsStorage);
        const priceId = PAPR_CHECKOUT_PRICE_IDS[input.tier][input.billingCycle];
        const members = await fetchWorkspaceMembers(
          profile.sessionToken!,
          profile.workspaceId!,
        );

        const url = await createCheckoutUrl({
          customerId: summary.stripeCustomerId,
          priceId,
          quantity: Math.max(members.length, 1),
        });
        await shell.openExternal(url);
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to start checkout",
        };
      }
    },
  );

  ipcMain.handle(
    "papr:start-credits-checkout",
    async (_event, input: { plan: PaprCreditPlanId; track?: PaprPlanTrack }) => {
      try {
        if (!isCreditPlanId(input?.plan)) throw new Error("Unknown plan.");
        const summary = await buildPlanSummary(ctx());
        if (!summary.canManageBilling) {
          throw new Error("Only the workspace owner can change plans.");
        }
        const profile = requireLoggedInProfile(deps.settingsStorage);
        // Already paying for a credits plan: checkout refuses existing subscribers and the
        // Stripe portal can't change plans, so switch this person's seat, like Settings → Team.
        if (hasPaidCreditsPlan(summary.credits?.plan)) {
          const result = await setBuilder(memoryBaseUrl(), profile.sessionToken!, profile.userId!, true, undefined, input.plan);
          invalidatePlanSummaryCache();
          return { success: true, switched: true, message: planSwitchMessage(input.plan, result) };
        }
        // Individual = one person. Team = one seat per builder; members pay per credit
        // (matches the memory server's seat sync, which would correct the count anyway).
        const seats = input.track === "individual"
          ? 1
          : countSeatHolders(await fetchWorkspaceMembers(profile.sessionToken!, profile.workspaceId!));
        const url = await createCreditsCheckoutUrl(profile.sessionToken!, "desktop", {
          workspaceId: profile.workspaceId!,
          organizationId: profile.organizationId || undefined,
          kind: "plan",
          plan: input.plan,
          seats,
        });
        await shell.openExternal(url);
        invalidatePlanSummaryCache();
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to start checkout",
        };
      }
    },
  );

  // Builder seats (credits billing). Owner/admin only — the server enforces it.
  ipcMain.handle("papr:get-builder-seats", async () => {
    try {
      const profile = requireLoggedInProfile(deps.settingsStorage);
      return { success: true, view: await fetchBuilders(memoryBaseUrl(), profile.sessionToken!) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Failed to load seats" };
    }
  });

  ipcMain.handle(
    "papr:set-builder",
    async (_event, input: { userId: string; builder: boolean; plan?: string }) => {
      try {
        if (typeof input?.builder !== "boolean") throw new Error("builder must be true or false");
        if (input.plan !== undefined && typeof input.plan !== "string") throw new Error("plan must be a string");
        const profile = requireLoggedInProfile(deps.settingsStorage);
        const result = await setBuilder(
          memoryBaseUrl(), profile.sessionToken!, input.userId, input.builder, undefined, input.plan,
        );
        invalidatePlanSummaryCache();
        return { success: true, result };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : "Failed to update seat" };
      }
    },
  );

  const creditsCall = (name: string, fn: (token: string, input: any) => Promise<unknown>) =>
    ipcMain.handle(name, async (_event, input) => {
      try {
        const profile = requireLoggedInProfile(deps.settingsStorage);
        const result = await fn(profile.sessionToken!, input);
        invalidatePlanSummaryCache();
        return { success: true, result };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : "Request failed" };
      }
    });
  creditsCall("papr:request-member", (t, i: { kind: MemberRequestKind }) => requestMember(memoryBaseUrl(), t, i?.kind));
  creditsCall("papr:decide-member-request", (t, i) => decideMemberRequest(memoryBaseUrl(), t, i));
  creditsCall("papr:set-member-policy", (t, i: { policy: MemberPolicy }) => setMemberPolicy(memoryBaseUrl(), t, i?.policy));
  creditsCall("papr:set-member-cap", (t, i: { capCredits: number }) => setMemberCap(memoryBaseUrl(), t, Number(i?.capCredits)));

  ipcMain.handle(
    "papr:start-expert-build-checkout",
    async (_event, input: { size: PaprExpertBuildSize; notes?: string }) => {
      try {
        if (!isSelfServeExpertBuild(input?.size)) throw new Error("Unknown build size.");
        const profile = requireLoggedInProfile(deps.settingsStorage);
        const url = await createCreditsCheckoutUrl(profile.sessionToken!, "desktop", {
          workspaceId: profile.workspaceId!,
          organizationId: profile.organizationId || undefined,
          kind: "expert_build",
          size: input.size,
          notes: typeof input.notes === "string" ? input.notes.slice(0, 450) : undefined,
        });
        await shell.openExternal(url);
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to start checkout",
        };
      }
    },
  );

  ipcMain.handle("papr:subscribe-developer-plan", async () => {
    try {
      const summary = await buildPlanSummary(ctx());
      if (!summary.canManageBilling) {
        throw new Error("Only the workspace owner can subscribe to a plan.");
      }
      if (!summary.stripeCustomerId) {
        throw new Error("No billing account found for this workspace.");
      }

      const profile = requireLoggedInProfile(deps.settingsStorage);
      const ensureResult = await ensureDeveloperStripeSubscription({
        sessionToken: profile.sessionToken!,
        workspaceId: profile.workspaceId!,
        organizationId: profile.organizationId!,
      });

      if (!ensureResult) {
        throw new Error("Could not activate the Builder plan.");
      }

      invalidatePlanSummaryCache();
      const refreshed = await buildPlanSummary(ctx());
      persistPlanSummaryToProfile(deps.settingsStorage, refreshed);

      return {
        success: true,
        created: ensureResult.created,
        alreadyActive: ensureResult.alreadyActive,
        summary: refreshed,
      };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to activate Builder plan",
      };
    }
  });

  ipcMain.handle("papr:set-metered-billing", async (_event, enabled: boolean) => {
    try {
      const result = await setSubscriptionMeteredBilling(ctx(), enabled);
      return { success: true, enabled: result.enabled };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : "Failed to update metered billing",
      };
    }
  });
}
