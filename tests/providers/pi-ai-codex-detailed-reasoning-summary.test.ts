import { describe, expect, it } from "vitest";
import {
  applyDetailedReasoningSummary,
  augmentPiAiCodexStreamOptions,
} from "../../src/gateway/services/providers/piAiCodexResponsesLite.js";

const base = { apiKey: "k", sessionId: "s", reasoning: "high" };

describe("Codex detailed reasoning summary", () => {
  it("upgrades summary auto -> detailed and keeps effort", () => {
    const out = applyDetailedReasoningSummary({
      reasoning: { effort: "high", summary: "auto" },
    });
    expect(out.reasoning).toEqual({ effort: "high", summary: "detailed" });
  });

  it("leaves bodies without reasoning untouched", () => {
    expect(applyDetailedReasoningSummary({ model: "x" })).toEqual({ model: "x" });
  });

  it("applies to standard models (Astra, Sol) via onPayload", async () => {
    const opts = augmentPiAiCodexStreamOptions("gpt-6.3-astra", base);
    const body = await opts.onPayload!(
      { reasoning: { effort: "high", summary: "auto" } },
      {},
    );
    expect((body as any).reasoning.summary).toBe("detailed");
  });

  it("applies to Responses Lite (Luna) and chains existing onPayload", async () => {
    let seen = false;
    const opts = augmentPiAiCodexStreamOptions("gpt-5.6-luna", {
      ...base,
      onPayload: (b) => {
        seen = true;
        return b;
      },
    });
    const body = await opts.onPayload!(
      { input: [], reasoning: { effort: "high", summary: "auto" } },
      {},
    );
    expect(seen).toBe(true);
    expect((body as any).reasoning.summary).toBe("detailed");
  });
});
