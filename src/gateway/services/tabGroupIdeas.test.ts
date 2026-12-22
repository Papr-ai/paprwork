import { describe, expect, it, vi } from "vitest";
import { ideasByTitles, isGeneric, suggestGroupIdeas, type TextFn } from "./tabGroupIdeas.js";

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
