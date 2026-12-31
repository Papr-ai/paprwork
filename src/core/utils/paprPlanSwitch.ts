/**
 * Settings → Billing plan cards: new subscribers go through Stripe checkout, but checkout
 * refuses anyone who already pays for a credits plan (dashboard answers 409) and Stripe's
 * customer portal has plan changes switched off. Existing subscribers switch the same way
 * Settings → Team does: memory's POST /v1/credits/builders/{userId} with the new plan
 * (upgrade charges the prorated difference now, downgrade starts at renewal).
 */

import { isCreditPlanId, type PaprCreditPlanId } from "../types/paprCreditPlans.js";
import { creditsPlanName } from "./paprCreditsPlanSummary.js";
import type { SetBuilderResult } from "./paprCreditSeats.js";

/** True when the org already has a paid credits plan, so a plan card means "switch", not "buy". */
export function hasPaidCreditsPlan(plan: string | null | undefined): plan is PaprCreditPlanId {
  return isCreditPlanId(plan);
}

/** One line for the Billing screen after a switch. Mirrors the Team tab wording. */
export function planSwitchMessage(plan: PaprCreditPlanId, result: SetBuilderResult | undefined): string {
  const name = creditsPlanName(plan);
  if (result?.seats?.error) return `You're on ${name}. Billing will catch up within the hour.`;
  return result?.when === "period_end" ? `You move to ${name} at renewal.` : `You're now on ${name}.`;
}
