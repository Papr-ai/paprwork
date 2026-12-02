import { describe, expect, it } from "vitest";
import type { AuthStatus } from "../hooks/useAuthStatus";
import {
  isChatGptPlanGatedModel,
  isRestrictedChatGptOnly,
  resolveAuthAwareDefaultModelIds,
  resolveGlobalDefaultForAuth,
} from "../utils/authAwareModelDefaults";

function status(over: Partial<AuthStatus["openai"]> = {}, extra: Partial<AuthStatus> = {}): AuthStatus {
  return {
    openai: { oauth: true, apiKey: false, preference: "oauth", chatgptPlan: "free", ...over },
    anthropic: { oauth: false, apiKey: false, preference: "oauth" },
    google: { apiKey: false },
    paprProxy: false,
    ...extra,
  };
}

describe("Free / Go ChatGPT default", () => {
  it("defaults Free and Go sign-ins to Luna", () => {
    expect(resolveGlobalDefaultForAuth(status())).toBe("gpt-5-6-luna");
    expect(resolveGlobalDefaultForAuth(status({ chatgptPlan: "go" }))).toBe("gpt-5-6-luna");
    expect(resolveAuthAwareDefaultModelIds(status())[0]).toBe("gpt-5-6-luna");
  });

  it("still defaults to Luna with Papr credits (the sign-in route runs first)", () => {
    expect(resolveGlobalDefaultForAuth(status({}, { paprProxy: true }))).toBe("gpt-5-6-luna");
  });

  it("leaves paid, unknown and multi-provider setups alone", () => {
    expect(resolveGlobalDefaultForAuth(status({ chatgptPlan: "plus" }))).toBe("auto");
    expect(resolveGlobalDefaultForAuth(status({ chatgptPlan: null }))).toBe("auto");
    expect(resolveGlobalDefaultForAuth(status({ apiKey: true }))).toBe("auto");
    expect(
      isRestrictedChatGptOnly(
        status({}, { anthropic: { oauth: true, apiKey: false, preference: "oauth" } }),
      ),
    ).toBe(false);
    expect(isRestrictedChatGptOnly(status({ oauth: false }))).toBe(false);
  });

  it("knows which GPT models the plan lacks", () => {
    expect(isChatGptPlanGatedModel("gpt-5-6-sol")).toBe(true);
    expect(isChatGptPlanGatedModel("gpt-6-astra")).toBe(true);
    expect(isChatGptPlanGatedModel("gpt-5-6-luna")).toBe(false);
    expect(isChatGptPlanGatedModel("gemini-3.8-flash")).toBe(false);
  });
});
