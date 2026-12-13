import { describe, expect, it } from "vitest";
import {
  AUTO_CAPABILITIES,
  AUTO_EFFORTS,
  DEFAULT_AUTO_LADDERS,
  resolveAutoRung,
  roundUp,
  routeTurn,
  type AutoRouteDecision,
} from "../../src/gateway/services/agent/jevTurnRouter.js";

const decision = (
  capability: AutoRouteDecision["capability"],
  effort: AutoRouteDecision["effort"],
): AutoRouteDecision => ({
  capability,
  rawCapability: capability,
  capabilityConfidence: 0.9,
  effort,
  rawEffort: effort,
  effortConfidence: 0.9,
  needsTools: false,
  jevMs: 12,
});

describe("Auto model routing — capability × effort", () => {
  it("Sonnet and Opus both take low/medium/high; Haiku takes none", () => {
    for (const effort of AUTO_EFFORTS) {
      expect(resolveAutoRung("anthropic", "strong", effort)).toEqual({
        model: "claude-sonnet-5-5",
        effort,
      });
      expect(resolveAutoRung("anthropic", "frontier", effort)).toEqual({
        model: "claude-opus-5-5",
        effort,
      });
    }
    expect(resolveAutoRung("anthropic", "basic", "high")).toEqual({ model: "claude-haiku-4-5" });
  });

  it("Gemini rungs never carry an effort", () => {
    for (const cap of AUTO_CAPABILITIES) {
      expect(resolveAutoRung("google", cap, "high")?.effort).toBeUndefined();
    }
  });

  it("every provider ladder covers every capability", () => {
    for (const ladder of Object.values(DEFAULT_AUTO_LADDERS)) {
      for (const cap of AUTO_CAPABILITIES) expect(ladder.models[cap]).toBeTruthy();
    }
  });

  it("low confidence rounds UP on each axis independently; top stays top", () => {
    expect(roundUp(AUTO_CAPABILITIES, "basic", 0.4)).toBe("strong");
    expect(roundUp(AUTO_CAPABILITIES, "strong", 0.6)).toBe("strong");
    expect(roundUp(AUTO_CAPABILITIES, "frontier", 0.1)).toBe("frontier");
    expect(roundUp(AUTO_EFFORTS, "low", 0.3)).toBe("medium");
    expect(roundUp(AUTO_EFFORTS, "high", 0.0)).toBe("high");
  });

  it("routeTurn: null decision or no ladder → caller keeps its config", async () => {
    expect(await routeTurn("anthropic", { userMessage: "hi" }, async () => null)).toBeNull();
    expect(
      await routeTurn("ollama", { userMessage: "hi" }, async () => decision("frontier", "high")),
    ).toBeNull();
  });

  it("routeTurn maps both axes through the provider ladder", async () => {
    const pick = await routeTurn(
      "anthropic",
      { userMessage: "is this schema design sound?" },
      async () => decision("frontier", "low"),
    );
    expect(pick?.rung).toEqual({ model: "claude-opus-5-5", effort: "low" });
    const oa = await routeTurn("openai", { userMessage: "hey" }, async () => decision("basic", "low"));
    expect(oa?.rung).toEqual({ model: "gpt-5-6-luna", effort: "low" });
  });
});

describe("Auto in the picker and defaults", () => {
  it("getPickerModels pins auto first even when the saved list predates it", async () => {
    const { getPickerModels } = await import("../../ui/constants/modelPicker.js");
    const ids = getPickerModels(["claude-sonnet-5-5", "gpt-5.5"]).map((m) => m.id);
    expect(ids[0]).toBe("auto");
    expect(ids.filter((id) => id === "auto")).toHaveLength(1);
  });

  it("new chats default to auto on any cloud path; local-only stays local", async () => {
    const { resolveGlobalDefaultForAuth } = await import("../../ui/utils/authAwareModelDefaults.js");
    const base = {
      anthropic: { oauth: false, apiKey: false },
      openai: { oauth: false, apiKey: false },
      google: { apiKey: false },
      paprProxy: false,
    } as any;
    expect(resolveGlobalDefaultForAuth({ ...base, paprProxy: true })).toBe("auto");
    expect(resolveGlobalDefaultForAuth({ ...base, google: { apiKey: true } })).toBe("auto");
    expect(resolveGlobalDefaultForAuth(base)).not.toBe("auto");
  });

  it("resolveAutoProvider follows the best reachable provider, not the catalog entry", async () => {
    const { resolveAutoProvider } = await import("../../ui/utils/buildAgentConfig.js");
    const only = (p: "anthropic" | "openai" | "google") =>
      ({
        anthropic: { oauth: false, apiKey: p === "anthropic" },
        openai: { oauth: false, apiKey: p === "openai" },
        google: { apiKey: p === "google" },
        paprProxy: false,
      }) as any;
    expect(resolveAutoProvider(only("google"))).toBe("google");
    expect(resolveAutoProvider(only("openai"))).toBe("openai");
    expect(resolveAutoProvider(only("anthropic"))).toBe("anthropic");
    expect(resolveAutoProvider(undefined)).toBe("anthropic");
  });
});

describe("Auto respects the user's enabled + reachable models", () => {
  const status = (p: Partial<Record<"anthropic" | "openai" | "google" | "proxy", boolean>>) =>
    ({
      anthropic: { oauth: false, apiKey: Boolean(p.anthropic) },
      openai: { oauth: Boolean(p.openai), apiKey: false },
      google: { apiKey: Boolean(p.google) },
      paprProxy: Boolean(p.proxy),
    }) as any;

  it("resolveAutoRung only picks from allowedModels, rounding up before down", () => {
    // Only Sonnet enabled: every capability lands on Sonnet.
    for (const cap of AUTO_CAPABILITIES) {
      expect(
        resolveAutoRung("anthropic", cap, "high", DEFAULT_AUTO_LADDERS, ["claude-sonnet-5-5"])?.model,
      ).toBe("claude-sonnet-5-5");
    }
    // Opus off, basic needed: Haiku. Frontier needed, only Haiku+Sonnet: Sonnet (not Haiku).
    const hs = ["claude-haiku-4-5", "claude-sonnet-5-5"];
    expect(resolveAutoRung("anthropic", "frontier", "high", DEFAULT_AUTO_LADDERS, hs)?.model).toBe(
      "claude-sonnet-5-5",
    );
    // Nothing on the ladder allowed → null, never a disabled model.
    expect(resolveAutoRung("anthropic", "strong", "medium", DEFAULT_AUTO_LADDERS, ["gpt-5-6-sol"])).toBeNull();
  });

  it("OpenAI ladder routes to the GPT-5.6 / GPT-6 models users actually pin", () => {
    const pinned = ["gpt-5-6-sol", "gpt-6-astra"];
    expect(resolveAutoRung("openai", "basic", "low", DEFAULT_AUTO_LADDERS, pinned)?.model).toBe("gpt-5-6-sol");
    expect(resolveAutoRung("openai", "frontier", "high", DEFAULT_AUTO_LADDERS, pinned)).toEqual({
      model: "gpt-6-astra",
      effort: "high",
    });
  });

  it("ChatGPT-only user with default picker: Auto runs on OpenAI, never Claude", async () => {
    const { buildAgentConfig } = await import("../../ui/utils/buildAgentConfig.js");
    const { getModelById } = await import("../../ui/constants/models.js");
    const { PICKER_DEFAULT_MODEL_IDS } = await import("../../ui/constants/modelPicker.js");
    const s = status({ openai: true });
    const isModelAvailable = (m: any) => m.provider === "openai";
    const config = buildAgentConfig({
      model: getModelById("auto")!,
      settings: {},
      systemPrompt: "sp",
      authStatus: s,
      enabledModelIds: PICKER_DEFAULT_MODEL_IDS,
      isModelAvailable,
      autoFallbackModelId: "claude-sonnet-5-5", // stale Claude default must be dropped
    });
    expect(config.provider).toBe("openai");
    expect(config.autoAllowedModels).toEqual(expect.arrayContaining(["gpt-5-6-sol", "gpt-6-3-astra"]));
    expect(config.autoAllowedModels?.some((id) => id.startsWith("claude"))).toBe(false);
    expect(config.autoFallbackModelId).toBeUndefined();
  });

  it("prefers a provider the user has enabled models on over ladder order", async () => {
    const { resolveAutoModelPlan } = await import("../../ui/utils/autoModelPlan.js");
    // Has Claude key but turned every Claude model off; pins Gemini.
    const plan = resolveAutoModelPlan({
      status: status({ anthropic: true, google: true }),
      enabledModelIds: ["gemini-3.8-flash", "gemini-3.1-pro-preview"],
      isModelAvailable: () => true,
      getModel: () => undefined,
    });
    expect(plan.provider).toBe("google");
    expect(plan.allowedModels).toEqual(["gemini-3.8-flash", "gemini-3.1-pro-preview"]);
  });

  it("disabled models are excluded even when reachable", async () => {
    const { resolveAutoModelPlan } = await import("../../ui/utils/autoModelPlan.js");
    const plan = resolveAutoModelPlan({
      status: status({ anthropic: true }),
      enabledModelIds: ["claude-sonnet-5-5"], // Opus/Haiku off
      isModelAvailable: () => true,
      getModel: () => undefined,
    });
    expect(plan).toEqual({ provider: "anthropic", allowedModels: ["claude-sonnet-5-5"] });
  });
});

describe("Auto vision guard", () => {
  const vision = (_p: string, id: string) => id !== "claude-haiku-4-5";
  it("image turn: basic capability routes to a vision model, not Haiku", async () => {
    const { visionAwareAllowedModels } = await import(
      "../../src/gateway/services/agent/jevTurnRouter.js"
    );
    const allowed = visionAwareAllowedModels("anthropic", undefined, true, vision as any);
    expect(allowed).not.toContain("claude-haiku-4-5");
    expect(resolveAutoRung("anthropic", "basic", "low", DEFAULT_AUTO_LADDERS, allowed)?.model).toBe(
      "claude-sonnet-5-5",
    );
  });
  it("no image: allow-list unchanged (Haiku still fine for basic)", async () => {
    const { visionAwareAllowedModels } = await import(
      "../../src/gateway/services/agent/jevTurnRouter.js"
    );
    const list = ["claude-haiku-4-5", "claude-sonnet-5-5"];
    expect(visionAwareAllowedModels("anthropic", list, false, vision as any)).toBe(list);
  });
  it("only blind models enabled: keeps them rather than failing", async () => {
    const { visionAwareAllowedModels } = await import(
      "../../src/gateway/services/agent/jevTurnRouter.js"
    );
    const list = ["claude-haiku-4-5"];
    expect(visionAwareAllowedModels("anthropic", list, true, vision as any)).toBe(list);
  });
});
