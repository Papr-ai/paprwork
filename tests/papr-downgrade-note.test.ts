import { describe, expect, it } from "vitest";
import { downgradeNote, type BuildersView } from "../src/core/utils/paprCreditSeats";
import { planSwitchMessage } from "../src/core/utils/paprPlanSwitch";

const view = (row: Record<string, unknown>): BuildersView => ({
  organizationId: "o", period: "p", plan: "cloud", seats: 1, stripeSeats: 1, seatsInSync: true,
  creditsPerBuilder: 30000, memberCap: 25000, members: [], memberUsage: [],
  periodEnd: "2027-01-21T22:01:25.085000+00:00",
  planOptions: [
    { key: "cloud", name: "Cloud", price: 30, credits: 30000 },
    { key: "cloud_plus", name: "Cloud Max 5x", price: 100, credits: 150000 },
    { key: "cloud_max", name: "Cloud Max 20x", price: 300, credits: 500000 },
  ],
  builderUsage: [{ userId: "me", roles: ["owner"], seat: true, grant: 150000, used: 1, state: "ok",
    overageCredits: 0, overageUsd: 0, ...row }],
});

describe("downgrade note under the credits meter", () => {
  it("says which credits stay until when, then the new plan", () => {
    expect(downgradeNote(view({ plan: "cloud", planUntilPeriodEnd: "cloud_plus" }), "me"))
      .toBe("Max 5x credits until Jan 21, then Cloud.");
    expect(downgradeNote(view({ plan: "cloud_plus", planUntilPeriodEnd: "cloud_max" }), "me"))
      .toBe("Max 20x credits until Jan 21, then Cloud Max 5x.");
  });
  it("nothing when there was no downgrade, or it's someone else's seat", () => {
    expect(downgradeNote(view({ plan: "cloud_plus" }), "me")).toBeNull();
    expect(downgradeNote(view({ plan: "cloud", planUntilPeriodEnd: "cloud_plus" }), "other")).toBeNull();
    expect(downgradeNote(null, "me")).toBeNull();
  });
  it("falls back to 'until renewal' without a period end", () => {
    const v = { ...view({ plan: "cloud", planUntilPeriodEnd: "cloud_plus" }), periodEnd: undefined };
    expect(downgradeNote(v, "me")).toBe("Max 5x credits until renewal, then Cloud.");
  });
});

describe("switch message", () => {
  it("a downgrade says renewal even when Stripe failed", () => {
    expect(planSwitchMessage("cloud", { when: "period_end", seats: { error: "x" } })).toBe("You move to Cloud at renewal.");
  });
});
