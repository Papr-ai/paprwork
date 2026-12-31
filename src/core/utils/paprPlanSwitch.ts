/**
 * Settings → Billing plan cards: new subscribers go through Stripe checkout, but checkout
 * refuses anyone who already pays for a credits plan (dashboard answers 409) and Stripe's
 * customer portal has plan changes switched off. Existing subscribers switch the same way
 * Settings → Team does: memory's POST /v1/credits/builders/{userId} with the new plan
 * (upgrade charges the prorated difference now, downgrade starts at renewal).
 */

import { isCreditPlanId, PAPR_CREDIT_PLANS, type PaprCreditPlanId } from "../types/paprCreditPlans.js";
import { creditsPlanName } from "./paprCreditsPlanSummary.js";
import type { SetBuilderResult } from "./paprCreditSeats.js";

/** True when the org already has a paid credits plan, so a plan card means "switch", not "buy". */
export function hasPaidCreditsPlan(plan: string | null | undefined): plan is PaprCreditPlanId {
  return isCreditPlanId(plan);
}

/** One line for the Billing screen after a switch. Mirrors the Team tab wording. */
export function planSwitchMessage(plan: PaprCreditPlanId, result: SetBuilderResult | undefined): string {
  const name = creditsPlanName(plan);
  // A downgrade waits for renewal whether or not Stripe answered; say that first.
  if (result?.when === "period_end") return `You move to ${name} at renewal.`;
  if (result?.seats?.error) return `You're on ${name}. Billing will catch up within the hour.`;
  return `You're now on ${name}.`;
}

/**
 * Plan button text while the click is in flight. Existing subscribers switch in place (no
 * Stripe page opens), so say what is happening; only new subscribers go to checkout.
 */
export function planButtonBusyLabel(current: string | null | undefined, target: PaprCreditPlanId): string {
  if (!hasPaidCreditsPlan(current)) return "Opening checkout…";
  const price = (k: string) => PAPR_CREDIT_PLANS.find((p) => p.id === k)?.pricePerSeat ?? 0;
  return price(target) > price(current) ? "Upgrading…" : "Switching…";
}
