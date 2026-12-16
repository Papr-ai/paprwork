/** Zoom out rules: where a drop lands, sections + filter, chip counts, highlight, reorder math, placing in a group. */
import { describe, expect, it } from "vitest";
import { OTHER, chipCounts, markParts, matchesQuery, placeInGroup, reorderIndices, spotAt, zoomSections } from "../../lib/tabZoom";
import type { TabGroup } from "../../lib/tabGroups";
import type { Tab } from "../../types/tabs";

const tab = (id: string, title = id): Tab => ({ id, type: "chat", entityId: id, title, parentTabId: null, childTabIds: [], displayMode: "standalone" });
const top = ["a", "b", "c", "d"].map((id) => tab(id, `Tab ${id}`));
const groups: TabGroup[] = [{ id: "fund", name: "Fundraising", color: "#0161E0", goal: "Pre-seed", tabIds: ["c", "a", "gone"] }];

describe("tab zoom", () => {
  it("reads a drop by where you let go: middle pairs, edges reorder", () => {
    expect(spotAt(50, 100, true)).toBe("pair");
    expect(spotAt(10, 100, true)).toBe("before");
    expect(spotAt(90, 100, true)).toBe("after");
    expect(spotAt(50, 100, false)).toBe("after");
    expect(spotAt(40, 100, false)).toBe("before");
  });

  it("groups first, then Other tabs; a filter keeps one section", () => {
    const all = zoomSections(top, groups, "");
    expect(all.map((s) => [s.name, s.tabs.map((t) => t.id)])).toEqual([["Fundraising", ["c", "a"]], ["Other tabs", ["b", "d"]]]);
    expect(zoomSections(top, groups, "fund").map((s) => s.id)).toEqual(["fund"]);
    expect(zoomSections(top, groups, OTHER).map((s) => s.id)).toEqual([OTHER]);
    expect(zoomSections(top, [], "")[0].name).toBe("All tabs");
  });

  it("counts chips without stale ids", () => {
    expect(chipCounts(top, groups)).toEqual({ "": 4, fund: 2, other: 2 });
  });

  it("searches pairs by either title and splits the match for highlighting", () => {
    expect(matchesQuery(["Fix Books", "Papr Books"], "papr")).toBe(true);
    expect(matchesQuery(["Fix Books"], "hipaa")).toBe(false);
    expect(matchesQuery(["x"], "  ")).toBe(true);
    expect(markParts("Investor Review", "rev")).toEqual(["Investor ", "Rev", "iew"]);
    expect(markParts("Investor Review", "zzz")).toEqual(["Investor Review", "", ""]);
  });

  it("uses the tab strip's index math", () => {
    const all = ["a", "b", "c", "d"].map((id) => ({ id }));
    expect(reorderIndices(all, "d", "b", false)).toEqual([3, 1]);
    expect(reorderIndices(all, "a", "c", true)).toEqual([0, 2]);
    expect(reorderIndices(all, "a", "b", false)).toBeNull();
    expect(reorderIndices(all, "a", "a", true)).toBeNull();
  });

  it("places a tab in a group next to another, or out of every group", () => {
    expect(placeInGroup(groups, "b", "fund", "c", true)[0].tabIds).toEqual(["c", "b", "a", "gone"]);
    expect(placeInGroup(groups, "b", "fund", "c")[0].tabIds).toEqual(["b", "c", "a", "gone"]);
    expect(placeInGroup(groups, "b", "fund")[0].tabIds).toEqual(["c", "a", "gone", "b"]);
    expect(placeInGroup(groups, "a", null)[0].tabIds).toEqual(["c", "gone"]);
  });
});
