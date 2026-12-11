import { describe, expect, it } from "vitest";
import { byRank, rankTier } from "./rank";
import { looksDone } from "./looksDone";

const now = new Date(2026, 11, 10, 12);
describe("rank", () => {
  it("tiers: live > late > today > Jev today > later > this week > rest", () => {
    expect(rankTier({ live: true, due: "2026-12-30" }, now)).toBe(0);
    expect(rankTier({ due: "2026-12-01" }, now)).toBe(1);
    expect(rankTier({ due: "2026-12-10" }, now)).toBe(2);
    expect(rankTier({ when: "now" }, now)).toBe(2);
    expect(rankTier({ when: "today" }, now)).toBe(3);
    expect(rankTier({ due: "2026-12-20" }, now)).toBe(4);
    expect(rankTier({ when: "this_week" }, now)).toBe(5);
    expect(rankTier({}, now)).toBe(6);
  });
  it("inside a tier: priority goal, then decision, then date, then input order", () => {
    const xs = [
      { id: "a", due: "2026-12-08" }, { id: "b", due: "2026-12-09", priority: true }, { id: "c", due: "2026-12-09", decide: true },
      { id: "d" }, { id: "e", live: true }, { id: "f", due: "2026-12-05" },
    ];
    expect(byRank(xs, (x) => x, now).map((x) => x.id)).toEqual(["e", "b", "c", "f", "a", "d"]);
  });
});

describe("looksDone", () => {
  it("their latest word says finished", () => {
    expect(looksDone({ reply: "Merged on master" })).toBe(true);
    expect(looksDone({ reply: "Done, sent it over" })).toBe(true);
  });
  it("promises and questions don't count", () => {
    expect(looksDone({ reply: "On it, I'll have the FAQ done by 5:30pm today." })).toBe(false);
    expect(looksDone({ reply: "Done with which version?" })).toBe(false);
    expect(looksDone({ reply: "Not done yet" })).toBe(false);
  });
  it("you wrote after their reply: not done", () => {
    expect(looksDone({ reply: "Done", replyAt: "2026-12-01T10:00:00Z", mine: { at: "2026-12-02T10:00:00Z" } })).toBe(false);
  });
});

import { dedupeItems, sameItem } from "./sameItem";
describe("sameItem", () => {
  it("same work, said differently", () => {
    expect(sameItem("Send the Techstars team the Papr OAuth approval request", "Send the Techstars team the Papr OAuth client and callback approval request")).toBe(true);
    expect(sameItem("Confirm or revise the Q3 Plan goal proposals in Home", "Confirm or revise the four Q3 Plan goal proposals in Home")).toBe(true);
    expect(sameItem("Write the pricing page FAQ", "Own and complete pricing page copy by Thursday")).toBe(false);
  });
  it("dedupe keeps the first and drops what shows elsewhere", () => {
    expect(dedupeItems(["Review the Q4 pricing doc", "Alpha", "alpha"], (x) => x, ["Review the Q4 pricing doc"])).toEqual(["Alpha"]);
  });
});
