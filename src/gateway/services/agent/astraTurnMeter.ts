import {
  astraStandard,
  isAstra63,
  type TokenUsageForCost,
} from "../CostCalculation.js";
import type { PiAiBillingUsage } from "../providers/piAiUsage.js";

type Step = {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number };
  raw?: unknown;
};
/** This object belongs to one turn, never the user/session. Count provider steps, not stream snapshots. */
export function astraTurnMeter(model: string) {
  if (!isAstra63(model)) return;
  let sum: number | undefined;
  let mixed = false;
  const add = (u: TokenUsageForCost) => {
    sum = (sum ?? 0) + astraStandard(u).totalCost;
  };
  return {
    total: () => (mixed ? undefined : sum),
    pi: (step: PiAiBillingUsage, actual: string) => {
      if (!isAstra63(actual)) {
        mixed = true;
        return;
      }
      add({ ...step, astraInput: "fresh" });
    },
    sdk: (u: Step) => {
      if (u.inputTokens === undefined) return;
      const raw = (
        u.raw as
          | {
              input_tokens_details?: {
                cached_tokens?: number;
                cache_write_tokens?: number;
                cache_write_tokens_details?: { ttl_12h_tokens?: number };
              };
            }
          | undefined
      )?.input_tokens_details;
      add({
        promptTokens: u.inputTokens,
        completionTokens: u.outputTokens ?? 0,
        astraInput: "inclusive",
        cacheReadTokens:
          raw?.cached_tokens ??
          u.inputTokenDetails?.cacheReadTokens ??
          u.cachedInputTokens,
        cacheWriteTokens:
          raw?.cache_write_tokens ?? u.inputTokenDetails?.cacheWriteTokens,
        cacheWrite12hTokens: raw?.cache_write_tokens_details?.ttl_12h_tokens,
      });
    },
  };
}
