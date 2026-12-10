import { describe, expect, it } from "vitest";
import { groupByTopic } from "./askGroups";

describe("Asked of you groups", () => {
  it("folds asks by topic in list order; untagged and unknown topics stay single", () => {
    const g = groupByTopic([{ id: 1, topic: "incidents" }, { id: 2, topic: null }, { id: 3, topic: "releases" }, { id: 4, topic: "incidents" }, { id: 5, topic: "weird" }]);
    expect(g.map((x) => [x.name, x.items.map((i) => i.id)])).toEqual([["Incidents", [1, 4]], ["", [2]], ["Releases", [3]], ["", [5]]]);
  });
});
