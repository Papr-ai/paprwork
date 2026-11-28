/** Focus never shows goal ids: "(G2)" and "(G7 → G3 → G1)" become the goal's name and its place. */
import { describe, expect, it } from "vitest";
import { goalNames, nameBrief, nameGoals, stripGoalIds } from "../components/Focus/page/goalNames";
import type { Brief } from "../components/Focus/page/brief";
import type { FocusGoal, GoalsResult } from "../components/Focus/page/focusApi";

const three = [{ id: "G8", title: "Update pricing plans" }, { id: "G1", title: "Ship a fast Paprwork v2" }] as FocusGoal[];
const goals = { goals: [{ id: "G8", title: "Update pricing plans" }, { id: "G1", title: "Ship a fast Paprwork v2" }, { id: "G3", title: "Grow to 200 paid teams" }], tree: [], isEmpty: false, proposedCount: 0, archive: [] } as unknown as GoalsResult;
const names = goalNames(three, goals);

describe("goal names", () => {
  it("drops ids from titles", () => {
    expect(stripGoalIds("Send revised metrics to Dale (G8)")).toBe("Send revised metrics to Dale");
    expect(stripGoalIds("Unblock Jessica (G7 → G3 → G1)")).toBe("Unblock Jessica");
  });

  it("spells out ids in prose: your #N goal for the three, the name otherwise", () => {
    expect(nameGoals("Promised Fri. (G7 → G3 → G1)", names)).toBe("Promised Fri. (for another goal)");
    expect(nameGoals("If G8 is still a goal", names)).toBe("If your #1 goal, “Update pricing plans” is still a goal");
    expect(nameGoals("Feeds G3", names)).toBe("Feeds “Grow to 200 paid teams”");
    expect(nameGoals("Confirm or edit 4 drafted goals (G1–Gn)", names)).toBe("Confirm or edit 4 drafted goals");
  });

  it("names a brief: chip from goal_id or the title, raw text kept for reviews", () => {
    const brief = { date: "2026-11-28", stale: false, hero: { subtitle: "Pricing (G8) is the one thing" },
      sections: [{ type: "priorities", title: "Today's Priorities", items: [
        { title: "Send metrics to Dale (G8)", why: "Promised Fri. (G8 → G33)", _id: "a", _review: null, _section: "x", _type: "priorities" },
        { title: "Reply to Corey", goal_id: "G3", why: "He asked twice", _id: "b", _review: null, _section: "x", _type: "priorities" },
      ] }] } as unknown as Brief;
    const out = nameBrief(brief, names)!;
    const [a, b] = out.sections[0].items!;
    expect(a).toMatchObject({ title: "Send metrics to Dale", why: "Promised Fri.", _goalLabel: "Goal #1 · Update pricing plans", _rawTitle: "Send metrics to Dale (G8)", _rawWhy: "Promised Fri. (G8 → G33)", _goalId: "G8" });
    expect(stripGoalIds("Confirm or edit 2 drafted goals (G1–Gn)")).toBe("Confirm or edit 2 drafted goals");
    expect(b).toMatchObject({ _goalLabel: "Grow to 200 paid teams", _goalId: "G3" });
    expect(out.hero.subtitle).toBe("Pricing (for your #1 goal, “Update pricing plans”) is the one thing");
  });
});
