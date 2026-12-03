import { describe, expect, it } from "vitest";
import type { AuthStatus } from "../hooks/useAuthStatus";
import {
  isChatGptPlanGatedModel,
  isRestrictedChatGptOnly,
  resolveAuthAwareDefaultModelIds,
  resolveGlobalDefaultForAuth,
  withChatGptPlanModels,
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

describe("withChatGptPlanModels", () => {
  const saved = [{ id: "auto" }, { id: "claude-sonnet-5-5" }, { id: "gpt-5-6-sol" }, { id: "gemini-3.8-flash" }];

  it("adds Luna next to the GPT models for Free / Go", () => {
    expect(withChatGptPlanModels(saved, status()).map((m) => m.id)).toEqual([
      "auto", "claude-sonnet-5-5", "gpt-5-6-luna", "gpt-5-6-sol", "gemini-3.8-flash",
    ]);
  });

  it("does not duplicate Luna or touch paid plans", () => {
    const withLuna = [...saved, { id: "gpt-5-6-luna" }];
    expect(withChatGptPlanModels(withLuna, status())).toHaveLength(5);
    expect(withChatGptPlanModels(saved, status({ chatgptPlan: "plus" }))).toHaveLength(4);
  });

  it("adds Luna for Free / Go even when Claude is connected too", () => {
    const both = status({}, { anthropic: { oauth: true, apiKey: false, preference: "oauth" } });
    expect(withChatGptPlanModels(saved, both).map((m) => m.id)).toContain("gpt-5-6-luna");
  });
});
