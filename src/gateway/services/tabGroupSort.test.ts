import { describe, expect, it, vi } from "vitest";
import { pick, suggestTabGroups } from "./tabGroupSort.js";
import type { JevFn } from "./focusAttribution.js";

const goals = [
  { id: "g1", title: "G1 Pre-seed raise", scope: "investors, pitch deck, data room" },
  { id: "g2", title: "papr-embed-v2", scope: "training, curation, weights" },
];
const tabs = [
  { id: "a", title: "Papr Investor pitch deck", type: "app" },
  { id: "b", title: "Release Desk", type: "app" },
  { id: "c", title: "New Chat", type: "chat" },
];

describe("suggestTabGroups", () => {
  it("puts confident tabs in their group and the rest in Not sure", async () => {
    const jev = vi.fn<JevFn>(async () => ({
      tab_1: { choice: "g1", probabilities: { g1: 0.92, NONE: 0.08 } },
      tab_2: { choice: "product", confidence: 0.81 },
      tab_3: { choice: "g2", probabilities: { g2: 0.4, NONE: 0.6 } },
    }));
    const out = await suggestTabGroups(tabs, goals, jev);
    expect(out.via).toBe("jev");
    expect(out.groups.map((g) => [g.name, g.tabIds])).toEqual([
      ["Pre-seed raise", ["a"]], ["papr-embed-v2", []], ["Product", ["b"]], ["Operations", []],
    ]);
    expect(out.unsure).toEqual(["c"]);
    expect(out.groups[0].goal).toBe("investors");
  });

  it("falls back to word matching when Jev is missing or fails", async () => {
    const fails = vi.fn<JevFn>(async () => { throw new Error("offline"); });
    for (const jev of [null, fails]) {
      const out = await suggestTabGroups([...tabs, { id: "d", title: "Fix Books: Brex sync" }], goals, jev);
      expect(out.via).toBe("words");
      const where = Object.fromEntries(out.groups.flatMap((g) => g.tabIds.map((id) => [id, g.key])));
      expect(where).toEqual({ a: "g1", b: "product", d: "ops" });
      expect(out.unsure).toEqual(["c"]);
    }
  });

  it("asks in batches of 20 and ignores bad rows", async () => {
    const many = Array.from({ length: 45 }, (_, i) => ({ id: `t${i}`, title: `Tab ${i}` }));
    const jev = vi.fn<JevFn>(async (_s, q) => Object.fromEntries(Object.keys(q).map((k) => [k, { choice: "NONE", confidence: 0.9 }])));
    const out = await suggestTabGroups([...many, { id: 5 } as never], goals, jev);
    expect(jev).toHaveBeenCalledTimes(3);
    expect(out.unsure).toHaveLength(45);
  });

  it("places a likely group that beats 'none of these' instead of leaving the tab in Not sure", () => {
    const keys = new Set(["g1", "g2", "product", "ops"]);
    expect(pick({ probabilities: { g1: 0.47, ops: 0.24, NONE: 0.19 } }, keys)).toBe("g1");
    expect(pick({ probabilities: { product: 0.41, ops: 0.36, NONE: 0.19 } }, keys)).toBe("product");
    expect(pick({ probabilities: { g2: 0.43, NONE: 0.48 } }, keys)).toBeNull();
    expect(pick({ probabilities: { g1: 0.25, g2: 0.24, NONE: 0.2 } }, keys)).toBeNull();
    expect(pick({ choice: "NONE", probabilities: { NONE: 0.98, product: 0.02 } }, keys)).toBeNull();
    expect(pick({ choice: "g1", confidence: 0.5 }, keys)).toBeNull();
  });

  it("re-sort keeps your groups: their tabs stay, new tabs can join them, a matching goal is not duplicated", async () => {
    const mine = [{ id: "mine1", name: "Pre-seed raise", tabIds: ["a"] }, { id: "mine2", name: "Hiring", tabIds: [] }];
    const jev = vi.fn<JevFn>(async (_s, q) => {
      expect(Object.keys(Object.values(q)[0]!.criteria!)).toEqual(expect.arrayContaining(["mine1", "mine2", "g2", "product", "ops", "NONE"]));
      expect(Object.keys(Object.values(q)[0]!.criteria!)).not.toContain("g1");
      return { tab_1: { choice: "mine2", probabilities: { mine2: 0.8, NONE: 0.2 } }, tab_2: { choice: "NONE", probabilities: { NONE: 0.9 } } };
    });
    const out = await suggestTabGroups(tabs, goals, jev, mine);
    expect(jev.mock.calls[0]![0]).not.toContain("pitch deck");
    expect(out.groups.slice(0, 2).map((g) => [g.key, g.name, g.tabIds])).toEqual([["mine1", "Pre-seed raise", ["a"]], ["mine2", "Hiring", ["b"]]]);
    expect(out.groups.map((g) => g.key)).not.toContain("g1");
    expect(out.unsure).toEqual(["c"]);
  });
});
