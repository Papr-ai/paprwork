import { describe, expect, it } from "vitest";
import {
  createTurnMetrics,
  describeProviderError,
  recordLoopEnd,
  recordProviderError,
  summarizeTurnMetrics,
} from "./turnMetrics.js";

describe("turn end diagnostics", () => {
  it("reports why an empty turn ended", () => {
    const m = createTurnMetrics();
    recordLoopEnd(m, { reason: "model_stop", modelFinishReason: "stop", responseId: "resp_1" });
    m.emptyCompletion = true;
    expect(summarizeTurnMetrics(m)).toMatchObject({
      loopEndReason: "model_stop",
      modelFinishReason: "stop",
      modelResponseId: "resp_1",
      emptyCompletion: true,
      providerError: null,
    });
  });

  it("keeps the first provider error and reads pi-ai error shapes", () => {
    const m = createTurnMetrics();
    recordProviderError(m, { errorMessage: "usage_limit_reached" });
    recordProviderError(m, new Error("later"));
    expect(m.providerError).toBe("usage_limit_reached");
    expect(describeProviderError({ error: { message: "401 Unauthorized" } })).toBe("401 Unauthorized");
    expect(describeProviderError("x".repeat(400))).toHaveLength(300);
  });
});
