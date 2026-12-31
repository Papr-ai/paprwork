import { describe, expect, it } from "vitest";
import { hasPaidCreditsPlan, planButtonBusyLabel, planSwitchMessage } from "../src/core/utils/paprPlanSwitch";

describe("billing plan switch", () => {
  it("existing paid plans switch the seat; new and free orgs go to checkout", () => {
    expect(hasPaidCreditsPlan("cloud")).toBe(true);
    expect(hasPaidCreditsPlan("cloud_plus")).toBe(true);
    expect(hasPaidCreditsPlan("cloud_max")).toBe(true);
    expect(hasPaidCreditsPlan("local")).toBe(false);
    expect(hasPaidCreditsPlan(undefined)).toBe(false);
    expect(hasPaidCreditsPlan(null)).toBe(false);
  });

  it("says what happened: upgrade now, downgrade at renewal, billing catching up", () => {
    expect(planSwitchMessage("cloud_plus", { when: "now" })).toBe("You're now on Cloud Max 5x.");
    expect(planSwitchMessage("cloud", { when: "period_end" })).toBe("You move to Cloud at renewal.");
    expect(planSwitchMessage("cloud_max", { seats: { error: "x" } })).toBe(
      "You're on Cloud Max 20x. Billing will catch up within the hour.",
    );
    expect(planSwitchMessage("cloud_plus", undefined)).toBe("You're now on Cloud Max 5x.");
  });

  it("busy button says upgrading/switching for subscribers, checkout only for new ones", () => {
    expect(planButtonBusyLabel("cloud", "cloud_plus")).toBe("Upgrading…");
    expect(planButtonBusyLabel("cloud_max", "cloud")).toBe("Switching…");
    expect(planButtonBusyLabel(null, "cloud")).toBe("Opening checkout…");
    expect(planButtonBusyLabel("local", "cloud_plus")).toBe("Opening checkout…");
  });
});
