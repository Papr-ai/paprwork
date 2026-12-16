/**
 * Tab groups rules: one group per tab, All tabs clusters by group, closed tabs drop out,
 * a chat's real id keeps its group, and Pen's draft moves (incl. drop on New group).
 */
import { describe, expect, it } from "vitest";
import { ALL, assignTabs, displayedTabs, hiddenTabs, monogram, nextColor, pruneGroups, renameTabId, type TabGroup } from "../../lib/tabGroups";
import { fromDraft, moveDraft, toDraft } from "../../components/Tabs/groups/sortDraft";
import type { Tab } from "../../types/tabs";

const tab = (id: string, title = id): Tab => ({ id, type: "chat", entityId: id, title, parentTabId: null, childTabIds: [], displayMode: "standalone" });
const tabs = ["a", "b", "c", "d", "e"].map((id) => tab(id));
const groups: TabGroup[] = [
  { id: "fund", name: "Fundraising", color: "#0161E0", tabIds: ["c", "a"] },
  { id: "prod", name: "Product", color: "#0CA678", tabIds: ["e"] },
];
const ids = (list: Tab[]) => list.map((t) => t.id);

describe("tab groups", () => {
  it("All tabs shows every tab, groups clustered first; a group shows only its tabs", () => {
    expect(ids(displayedTabs(tabs, groups, ALL))).toEqual(["c", "a", "e", "b", "d"]);
    expect(ids(displayedTabs(tabs, groups, "fund"))).toEqual(["c", "a"]);
    expect(ids(hiddenTabs(tabs, groups, "fund"))).toEqual(["b", "d", "e"]);
    expect(ids(displayedTabs(tabs, [], ALL))).toEqual(ids(tabs));
  });

  it("keeps a tab in one group at most; null takes it out of every group", () => {
    const moved = assignTabs(groups, ["a"], "prod");
    expect(moved.map((g) => g.tabIds)).toEqual([["c"], ["e", "a"]]);
    expect(assignTabs(moved, ["a", "e"], null).map((g) => g.tabIds)).toEqual([["c"], []]);
  });

  it("drops closed tabs and follows a chat's new id", () => {
    expect(pruneGroups(groups, new Set(["a", "e"])).map((g) => g.tabIds)).toEqual([["a"], ["e"]]);
    expect(pruneGroups(groups, new Set(["a", "c", "e"]))).toBe(groups);
    expect(renameTabId(groups, "a", "chat-real")[0].tabIds).toEqual(["c", "chat-real"]);
  });

  it("picks an unused color and a monogram letter", () => {
    expect(nextColor(groups)).toBe("#7C5CFF");
    expect(monogram("# Quantum AI memory")).toBe("Q");
    expect(monogram("@Amir: HIPAA")).toBe("A");
    expect(monogram("")).toBe("·");
  });
});

describe("Pen's sort draft", () => {
  const draft = toDraft({
    groups: [{ key: "g1", name: "Fundraising", goal: "investors", tabIds: ["a", "b"] }, { key: "product", name: "Product", tabIds: ["c"] }],
    unsure: ["d"],
  });

  it("moves a tab between groups and into Not sure", () => {
    const one = moveDraft(draft, "b", "product").draft;
    expect(one.groups.map((g) => g.tabIds)).toEqual([["a"], ["c", "b"]]);
    const two = moveDraft(one, "a", "").draft;
    expect(two.unsure).toEqual(["d", "a"]);
  });

  it("dropping on New group makes a group with that tab and returns its key", () => {
    const { draft: next, created } = moveDraft(draft, "d", null);
    expect(created).toBeTruthy();
    const made = next.groups.find((g) => g.key === created)!;
    expect(made).toMatchObject({ name: "New group", tabIds: ["d"] });
    expect(next.unsure).toEqual([]);
    expect(new Set(next.groups.map((g) => g.color)).size).toBe(next.groups.length);
  });

  it("saves only groups with tabs, keeping goal and trimmed names", () => {
    const renamed = { ...draft, groups: draft.groups.map((g) => (g.key === "g1" ? { ...g, name: "  Raise  " } : g)) };
    const saved = fromDraft(moveDraft(renamed, "c", "g1").draft);
    expect(saved.map((g) => [g.name, g.tabIds, g.goal])).toEqual([["Raise", ["a", "b", "c"], "investors"]]);
  });
});
