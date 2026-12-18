/**
 * Stripe pages (billing portal, checkout) via the dashboard. Each returns a URL; the caller
 * opens it (desktop: shell.openExternal, web: the browser navigates). `source` picks where
 * Stripe sends people back to (papr-dev-platform billingReturn.ts BILLING_APPS).
 */
import type { PaprCreditPlanId, PaprExpertBuildSize } from "../types/paprCreditPlans.js";
import { PAPR_PLATFORM_URL, type BillingSource } from "./billingContext.js";

export async function createCustomerPortalUrl(customerId: string, source: BillingSource): Promise<string> {
  const response = await fetch(`${PAPR_PLATFORM_URL}/api/createCustomerPortalSession`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // source: "desktop" → Stripe's "Return to Papr" opens Papr Work (public
    // /billing/return page) instead of the dashboard, whose first-visit setup used to
    // create a second org for desktop users.
    body: JSON.stringify({ customerId, source }),
  });

  const data = (await response.json()) as { url?: string; error?: string };
  if (!response.ok || !data.url) {
    throw new Error(data.error || "Unable to open billing portal");
  }
  return data.url;
}

export async function createCheckoutUrl(input: {
  customerId: string;
  priceId: string;
  quantity?: number;
}): Promise<string> {
  const response = await fetch(`${PAPR_PLATFORM_URL}/api/create-checkout-session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      priceId: input.priceId,
      customerId: input.customerId,
      quantity: input.quantity ?? 1,
      mode: "subscription",
      trial_period_days: 0,
      success_url: `${PAPR_PLATFORM_URL}/?checkout_success=true`,
      cancel_url: `${PAPR_PLATFORM_URL}/?checkout_canceled=true`,
    }),
  });

  const data = (await response.json()) as { url?: string; error?: string };
  if (!response.ok || !data.url) {
    throw new Error(data.error || "Unable to start checkout");
  }
  return data.url;
}

/**
 * Credits plans + Expert Builder checkout. The dashboard resolves the org and Stripe
 * customer from the workspace the session administers (never from this body) and stamps
 * subscription.metadata.papr_org_id, which the memory server webhook uses to switch plan.
 */
export async function createCreditsCheckoutUrl(
  sessionToken: string,
  source: BillingSource,
  body: (
    | { workspaceId: string; kind: "plan"; plan: PaprCreditPlanId; seats: number }
    | { workspaceId: string; kind: "expert_build"; size: PaprExpertBuildSize; notes?: string }
  ) & {
    /** The org this app's API key meters against. The dashboard verifies it belongs to
     *  workspaceId; without it, checkout bills WorkSpace.organization, which can be a
     *  different org on the same workspace (paid plan lands where we don't meter). */
    organizationId?: string;
  },
): Promise<string> {
  const response = await fetch(`${PAPR_PLATFORM_URL}/api/v1/billing/credits-checkout`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Parse-Session-Token": sessionToken },
    // source=desktop: after paying, land on the public /billing/success page (the
    // browser usually has no dashboard session, so the dashboard would bounce to Auth0).
    body: JSON.stringify({ ...body, source }),
  });
  const data = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!response.ok || !data.url) {
    throw new Error(data.error || "Unable to start checkout");
  }
  return data.url;
}
