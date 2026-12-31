/**
 * GPT-6.3 Astra (Issue #1583).
 *
 * Three properties are not variations on `gpt-6-astra`, and those are what
 * this pins:
 *
 *  - OpenAI names it with a dot (`gpt-6.3-astra`). The picker id is dash-form
 *    (`gpt-6-3-astra`), so pass-through — correct for `gpt-6-astra` — would
 *    send an id the API does not know.
 *  - Cache read is $0.40 against $8 input: 0.05×, half the global default.
 *  - Premium gating is prefix-based, and `gpt-6-astra` does not prefix-match
 *    `gpt-6-3-astra`.
 */

import { describe, it, expect } from "vitest";
import { ModelFallback } from "../../src/core/agents/ModelFallback";
import { isPremiumProxyModel } from "../../src/core/agents/premiumModels";
import {
  calculateCostWithCache,
  resolveModelPricing,
} from "../../src/gateway/services/CostCalculation";
import { openAIModelAcceptsMaxEffort } from "../../src/gateway/utils/openAIMaxEffort";
import {
  isOpenAICodexModel,
  normalizeOpenAIModelId,
  toOpenAIReasoningEffort,
} from "../../src/gateway/utils/modelNormalizer";
import {
  effortLevelsForModel,
  MODEL_CONTEXT_WINDOWS,
} from "../../ui/constants/modelControls";
import { CHAT_MODELS } from "../../ui/constants/models";
import {
  PICKER_DEFAULT_MODEL_IDS,
  PRE_GPT_6_3_ASTRA_PICKER_DEFAULT_MODEL_IDS,
  isChatPickerModelId,
  migrateEnabledPickerModelIds,
} from "../../ui/constants/modelPicker";

const PICKER_ID = "gpt-6-3-astra";
const API_ID = "gpt-6.3-astra";

function model() {
  const m = CHAT_MODELS.find((x) => x.id === PICKER_ID);
  if (!m) throw new Error(`${PICKER_ID} missing from CHAT_MODELS`);
  return m;
}

describe("GPT-6.3 Astra registry", () => {
  it("is an OpenAI chat model shown in the picker", () => {
    expect(model().provider).toBe("openai");
    expect(model().maxTokens).toBe(128_000);
    expect(isChatPickerModelId(PICKER_ID)).toBe(true);
  });

  it("has a 1.05M context window on both sides", () => {
    expect(MODEL_CONTEXT_WINDOWS[PICKER_ID]).toBe(1_050_000);
    expect(new ModelFallback().getModelInfo(PICKER_ID)?.contextWindow).toBe(
      1_050_000,
    );
  });

  it("replaces GPT-6 Astra in defaults and upgrades untouched lists", () => {
    expect(PICKER_DEFAULT_MODEL_IDS).toContain(PICKER_ID);
    expect(PICKER_DEFAULT_MODEL_IDS).not.toContain("gpt-6-astra");
    const migrated = migrateEnabledPickerModelIds([
      ...PRE_GPT_6_3_ASTRA_PICKER_DEFAULT_MODEL_IDS,
    ]);
    expect(migrated).toEqual([...PICKER_DEFAULT_MODEL_IDS]);
  });

  it("keeps GPT-6 Astra for users who picked it by hand", () => {
    expect(migrateEnabledPickerModelIds(["gpt-6-astra", "gpt-5-6-sol"])).toEqual(
      ["gpt-6-astra", "gpt-5-6-sol"],
    );
  });
});

describe("GPT-6.3 Astra request id", () => {
  it("sends the dot-form API id", () => {
    expect(normalizeOpenAIModelId(PICKER_ID)).toBe(API_ID);
    expect(normalizeOpenAIModelId(API_ID)).toBe(API_ID);
  });

  it("does not disturb GPT-6 Astra", () => {
    expect(normalizeOpenAIModelId("gpt-6-astra")).toBe("gpt-6-astra");
  });

  it("is reachable over ChatGPT sign-in", () => {
    expect(isOpenAICodexModel(PICKER_ID)).toBe(true);
    expect(isOpenAICodexModel(API_ID)).toBe(true);
  });

  it("offers and sends max effort", () => {
    expect(openAIModelAcceptsMaxEffort(PICKER_ID)).toBe(true);
    expect(effortLevelsForModel(model())).toContain("max");
    expect(toOpenAIReasoningEffort("max", API_ID)).toBe("max");
  });
});

describe("GPT-6.3 Astra billing", () => {
  it("is $8 / $40 under either id", () => {
    for (const id of [PICKER_ID, API_ID]) {
      const p = resolveModelPricing(id);
      expect(p?.input).toBe(8);
      expect(p?.output).toBe(40);
    }
  });

  it("uses long-context rates for a synthetic 1M in and 1M out", () => {
    expect(
      calculateCostWithCache(API_ID, {
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
      }),
    ).toBeCloseTo(76, 6);
  });

  it("reads cache at $0.80 (0.05×) for a long request", () => {
    expect(
      calculateCostWithCache(PICKER_ID, {
        promptTokens: 1_000_000,
        completionTokens: 0,
        cacheReadTokens: 1_000_000,
      }),
    ).toBeCloseTo(0.8, 6);
  });

  it("writes cache at $20 (1.25×) for a long request", () => {
    expect(
      calculateCostWithCache(API_ID, {
        promptTokens: 1_000_000,
        completionTokens: 0,
        cacheWriteTokens: 1_000_000,
      }),
    ).toBeCloseTo(20, 6);
  });

  it("is premium on Papr credits ($8 input ≥ $1.50)", () => {
    expect(isPremiumProxyModel(PICKER_ID)).toBe(true);
    expect(isPremiumProxyModel(API_ID)).toBe(true);
  });
});
