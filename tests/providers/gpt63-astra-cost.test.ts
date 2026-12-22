import { expect, it } from "vitest";
import {
  astraStandard,
  calculateCostBreakdown,
  calculateCostWithCache,
} from "../../src/gateway/services/CostCalculation";
import { astraTurnMeter } from "../../src/gateway/services/agent/astraTurnMeter";
import { createAssistantStoredMessage } from "../../src/gateway/services/agent/messagePersistence";
const id = "gpt-6-3-astra",
  model = "gpt-6.3-astra";
it.each([id, model])("whole-request pricing for %s", (name) => {
  const u = {
    completionTokens: 10000,
    cacheReadTokens: 100000,
    cacheWriteTokens: 10000,
  };
  expect(
    calculateCostWithCache(name, { ...u, promptTokens: 272000 }),
  ).toBeCloseTo(1.836, 7);
  expect(
    calculateCostWithCache(name, { ...u, promptTokens: 272001 }),
  ).toBeCloseTo(3.472016, 7);
  expect(
    calculateCostWithCache(name, {
      ...u,
      promptTokens: 162001,
      astraInput: "fresh",
    }),
  ).toBeCloseTo(3.472016, 7);
  expect(
    calculateCostBreakdown(name, 272001, 10000, 100000, 10000).outputCost,
  ).toBeCloseTo(0.6, 7);
  expect(
    calculateCostWithCache(name, {
      ...u,
      promptTokens: 272001,
      cacheWrite12hTokens: 5000,
    }),
  ).toBeCloseTo(3.572016, 7);
});
it("counts mixed cache TTLs once", () => {
  const m = astraTurnMeter(id)!;
  m.sdk({
    inputTokens: 12000,
    outputTokens: 0,
    raw: {
      input_tokens_details: {
        cached_tokens: 4000,
        cache_write_tokens: 7000,
        cache_write_tokens_details: { ttl_12h_tokens: 4000 },
      },
    },
  });
  expect(m.total()).toBeCloseTo(0.1196, 7);
});
it("prices individual calls then persists the sum; 2x200k is not a long request", () => {
  const m = astraTurnMeter(id)!;
  m.sdk({ inputTokens: 200000, outputTokens: 1000 });
  m.sdk({ inputTokens: 200000, outputTokens: 1000 });
  expect(m.total()).toBeCloseTo(3.28, 7);
  const message = createAssistantStoredMessage({
    chatId: "local",
    model: id,
    assistantText: "ok",
    thinkingText: "",
    toolCalls: [],
    toolResults: [],
    usage: {
      promptTokens: 400000,
      completionTokens: 2000,
      astraStepCostUsd: m.total(),
    },
  });
  expect(message.cost).toBeCloseTo(3.28, 7);
  m.pi(
    {
      promptTokens: 260000,
      completionTokens: 1000,
      cacheReadTokens: 30000,
      cacheWriteTokens: 0,
      totalTokens: 291000,
    },
    model,
  );
  expect(m.total()).toBeCloseTo(3.28 + 4.16 + 0.024 + 0.06, 7);
});
it("does not reinterpret older models or infer tiers from unknown aggregates", () => {
  expect(astraTurnMeter("gpt-6-astra")).toBeUndefined();
  expect(
    astraStandard({
      promptTokens: 400000,
      completionTokens: 0,
      aggregate: true,
    }).totalCost,
  ).toBeCloseTo(3.2, 7);
  expect(
    calculateCostWithCache("gpt-6-astra", {
      promptTokens: 400000,
      completionTokens: 0,
    }),
  ).toBeCloseTo(4, 7);
});
