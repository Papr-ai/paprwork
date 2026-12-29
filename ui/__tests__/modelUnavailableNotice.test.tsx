// @vitest-environment jsdom
/** A model that can't run shows in the composer status chip, not a footer box. */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ProviderErrorChip } from "../components/Chat/ProviderErrorChip";
import { modelUnavailableNotice } from "../utils/modelAvailabilityMessage";

const lock = vi.hoisted(() => ({ reason: "subscription_required" as string | undefined }));
vi.mock("../stores/paprCloudFeatureStore", () => ({
  checkPaprCloudFeature: () => (lock.reason ? { allowed: false, lockReason: lock.reason } : null),
}));
vi.mock("../lib/ensureSettingsTab", () => ({ ensureSettingsTab: vi.fn() }));

const gemini = { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", provider: "google" } as never;

describe("modelUnavailableNotice", () => {
  it("names the model and the way out, without system terms", () => {
    const n = modelUnavailableNotice(gemini);
    expect(n.headline).toBe("Gemini needs a plan");
    expect(n.guidance).toContain("Gemini 3.8 Flash");
    expect(n.guidance).toContain("pick another model");
    expect(`${n.headline} ${n.guidance}`).not.toMatch(/Papr Cloud subscription|OAuth/);
    expect(n.action).toBe("settings");
  });

  it("without a plan lock it asks for a Google key", () => {
    lock.reason = undefined;
    expect(modelUnavailableNotice(gemini).headline).toBe("Gemini not connected");
    lock.reason = "subscription_required";
  });

  it("renders as the standard status chip, closed until clicked", () => {
    render(<ProviderErrorChip notice={modelUnavailableNotice(gemini)} />);
    expect(screen.getByTestId("provider-notice-chip").textContent).toContain("Gemini needs a plan");
    expect(screen.queryByTestId("provider-notice-panel")).toBeNull();
  });
});
