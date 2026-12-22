import { describe, expect, it, vi } from "vitest";
import { fillGroup, ideasByTitles, isGeneric, suggestGroupIdeas, type TextFn } from "./tabGroupIdeas.js";
import type { JevFn } from "./focusAttribution.js";

const tabs = [
  { id: "a", title: "Scout App Database Setup Completion", type: "chat" },
  { id: "b", title: "Scout", type: "app" },
  { id: "c", title: "Security Incident Response Process", type: "chat" },
  { id: "d", title: "Security Incident Information Source", type: "chat" },
  { id: "e", title: "Incident Desk", type: "app" },
  { id: "f", title: "Quick question about regex", type: "chat" },
];

describe("suggestGroupIdeas", () => {
  it("uses the model's project-level groups, maps tab numbers to ids, and drops broad categories", async () => {
    const text = vi.fn<TextFn>(async () => JSON.stringify({ groups: [
      { name: "Product", why: "all product", tabs: [1, 2, 3] },
      { name: "Security incident response", why: "Same incident: process, sources and the desk", tabs: [3, 4, 5] },
      { name: "Scout app", why: "Building the Scout app", tabs: [1, 2] },
    ] }));
    const out = await suggestGroupIdeas(tabs, text);
    expect(out.via).toBe("model");
    expect(out.groups.map((g) => [g.name, g.tabIds])).toEqual([["Security incident response", ["c", "d", "e"]], ["Scout app", ["a", "b"]]]);
    expect(out.groups[0].why).toMatch(/incident/);
  });

  it("falls back to shared phrases in titles when the model is missing or returns junk", async () => {
    for (const text of [null, vi.fn<TextFn>(async () => "sorry")]) {
      const out = await suggestGroupIdeas(tabs, text);
      expect(out.via).toBe("titles");
      const names = out.groups.map((g) => g.name);
      expect(names).toContain("Security Incident");
      expect(names).toContain("Scout");
      expect(names.some(isGeneric)).toBe(false);
    }
  });

  it("keeps the phrase as written in the titles", () => {
    const g = ideasByTitles([{ id: "x", title: "MCP Build Card" }, { id: "y", title: "MCP Result Display" }]);
    expect(g.map((i) => i.name)).toEqual(["MCP"]);
  });

  it("never suggests a group with fewer than 2 tabs, and returns nothing for fewer than 2 tabs", async () => {
    expect(ideasByTitles(tabs).every((g) => g.tabIds.length >= 2)).toBe(true);
    expect((await suggestGroupIdeas(tabs.slice(0, 1), null)).groups).toEqual([]);
  });
});

describe("fillGroup", () => {
  it("ticks the tabs Jev says belong, keeps seeds unless Jev is clearly against them", async () => {
    const jev = vi.fn<JevFn>(async () => ({
      tab_1: { choice: "OUT", probabilities: { IN: 0.1, OUT: 0.9 } },
      tab_2: { choice: "OUT", probabilities: { IN: 0.1, OUT: 0.9 } },
      tab_3: { choice: "IN", probabilities: { IN: 0.95, OUT: 0.05 } },
      tab_4: { choice: "IN", probabilities: { IN: 0.9, OUT: 0.1 } },
      tab_5: { choice: "IN", probabilities: { IN: 0.55, OUT: 0.45 } },
      tab_6: { choice: "OUT", probabilities: { IN: 0.05, OUT: 0.95 } },
    }));
    const out = await fillGroup({ name: "Security incident response", seeds: ["c", "e"] }, tabs, jev);
    expect(out).toEqual({ tabIds: ["c", "d", "e"], via: "jev" });
    expect(jev.mock.calls[0][0]).toMatch(/Security incident response/);
  });

  it("falls back to the suggestion's own tabs without Jev or when Jev fails", async () => {
    expect(await fillGroup({ name: "Scout app", seeds: ["a", "b", "zz"] }, tabs, null)).toEqual({ tabIds: ["a", "b"], via: "seeds" });
    const bad = vi.fn<JevFn>(async () => { throw new Error("down"); });
    expect((await fillGroup({ name: "Scout app", seeds: ["a"] }, tabs, bad)).tabIds).toEqual(["a"]);
  });
});
