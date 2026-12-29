import { describe, expect, it } from "vitest";
import { localLlmHistoryIncludesSummary, mergePaprRecentIntoLocal } from "../../src/gateway/services/storage/HybridStorageProvider.js";

describe("localLlmHistoryIncludesSummary", () => {
  it("returns false for plain message rows", () => {
    expect(
      localLlmHistoryIncludesSummary([
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ]),
    ).toBe(false);
  });

  it("returns true when local injected __summary", () => {
    expect(
      localLlmHistoryIncludesSummary([
        { __summary: "Earlier context…" },
        { role: "user", content: "hello" },
      ]),
    ).toBe(true);
  });

  it("returns false for nullish entries", () => {
    expect(localLlmHistoryIncludesSummary([null, undefined, "x"])).toBe(false);
  });
});

describe("mergePaprRecentIntoLocal", () => {
  const papr = [
    { role: "user", content: "Build Trip Planner", timestamp: "2026-12-29T17:32:57Z" },
    { role: "assistant", content: "Plan made", timestamp: "2026-12-29T17:34:20Z" },
    { role: "user", content: "[SYSTEM: continue]", timestamp: "2026-12-29T17:34:36Z" },
  ];

  it("fresh instance: keeps Papr's earlier messages before this turn's local message", () => {
    const local = [{ role: "user", content: "[SYSTEM: continue]", timestamp: "2026-12-29T17:34:36.238Z" }];
    const out = mergePaprRecentIntoLocal(papr, local);
    expect(out.map((m) => m.content)).toEqual(["Build Trip Planner", "Plan made", "[SYSTEM: continue]"]);
  });

  it("same instance: local already has everything, nothing is added", () => {
    const local = papr.map((m) => ({ ...m, toolCalls: [] }));
    expect(mergePaprRecentIntoLocal(papr, local)).toHaveLength(3);
  });

  it("no local messages: all of Papr's", () => {
    expect(mergePaprRecentIntoLocal(papr, [])).toHaveLength(3);
  });
});
