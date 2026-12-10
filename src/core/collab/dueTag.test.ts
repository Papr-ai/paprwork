import { describe, expect, it } from "vitest";
import { dueRank, dueTag } from "./dueTag";

const now = new Date(2026, 11, 10, 15); // Thu Dec 10 2026

describe("due tag", () => {
  it("late, today, tomorrow, weekday, date", () => {
    expect(dueTag("2026-12-07", null, now)).toMatchObject({ text: "3d late", tone: "late" });
    expect(dueTag("2026-12-10", null, now)).toMatchObject({ text: "Due today", tone: "today" });
    expect(dueTag("2026-12-11", null, now)).toMatchObject({ text: "Due tomorrow", tone: "soon" });
    expect(dueTag("2026-12-14", null, now)?.text).toBe("Due Mon");
    expect(dueTag("2026-12-28", null, now)).toMatchObject({ text: "Due Dec 28", tone: "later" });
  });
  it("only real dates: no due, or words, means no tag", () => {
    expect(dueTag(null, null, now)).toBeNull();
    expect(dueTag("soon", null, now)).toBeNull();
  });
  it("hover says who set it", () => {
    expect(dueTag("2026-12-11", "Corey asked", now)?.title).toBe("Corey asked · due Fri, Dec 11");
  });
  it("ranks late first, undated last", () => {
    expect(["2026-12-14", null, "2026-12-07"].sort((a, b) => dueRank(a, now) - dueRank(b, now))).toEqual(["2026-12-07", "2026-12-14", null]);
  });
});
