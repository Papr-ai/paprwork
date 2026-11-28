/** Stale goals rank down, and Pen's unconfirmed three follow where your time goes (weekly). */
import { describe, expect, it } from "vitest";
import { scoreFocusCandidates, type ActivityChat, type FocusCandidateInput } from "../../src/gateway/services/focusGoalsScoring.js";
import { refreshPenPicks, type FocusFile } from "../../src/gateway/services/focusGoals.js";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const DAY = 86_400_000;
const chat = (id: string, text: string, hours7: number, hours30 = hours7): ActivityChat => ({ id, text, updatedAt: "2026-11-27T10:00:00Z", hours7, hours30 });
const FILLER = Array.from({ length: 30 }, (_, i) => chat(`f${i}`, `Misc chat ${i} about calendars lunch plans`, 0.1));

const GOALS: FocusCandidateInput[] = [
  // Old, broad, flagged at-risk by Sleep, nothing in 30 days: used to win on the at-risk boost.
  { id: "G1", title: "Ship a fast resilient platform", origin: "identity", status: "at-risk", level: "L1", priority: 1, confidence: "high" },
  { id: "G8", title: "Update pricing plans", origin: "identity", status: "at-risk", level: "L1", priority: 2, confidence: "high" },
  { id: "G31", title: "Add PR review quality checks", origin: "identity", status: "proposed", level: "L1", priority: 3, confidence: "medium" },
  { id: "G34", title: "Launch Gmail and Drive connectors", origin: "identity", status: "proposed", level: "L1", priority: 4, confidence: "medium" },
];

describe("stale goals", () => {
  const res = scoreFocusCandidates({
    goals: GOALS, onboarding: [], logs: [], tasks: [], apps: [], now: NOW,
    chats: [chat("a", "PR review quality checks SLA", 8), chat("b", "Gmail Drive connectors launch", 3), chat("c", "pricing plans annual", 1), ...FILLER],
    // Jev's chat → goal assignments (what production uses), so the test is about ranking, not keyword matching.
    chatGoals: new Map([["a", "G31"], ["b", "G34"], ["c", "G8"]]),
  });
  it("a goal with no activity in 30 days ranks below active ones, whatever its status", () => {
    const ids = res.ranked.map((g) => g.id);
    expect(ids.indexOf("G1")).toBeGreaterThan(ids.indexOf("G31"));
    expect(ids.indexOf("G1")).toBeGreaterThan(ids.indexOf("G34"));
    expect(res.top.map((g) => g.id)).not.toContain("G1");
  });
  it("says why", () => {
    const g1 = res.ranked.find((g) => g.id === "G1")!;
    expect(g1.signals.stale).toBe(true);
    expect(g1.why).toMatch(/^No activity in 30 days/);
    expect(res.ranked.find((g) => g.id === "G8")!.signals.stale).toBeUndefined();
  });
});

describe("Pen's unconfirmed picks", () => {
  const res = scoreFocusCandidates({
    goals: GOALS, onboarding: [], logs: [], tasks: [], apps: [], now: NOW,
    chats: [chat("a", "PR review quality checks SLA", 8), chat("b", "Gmail Drive connectors launch", 3), chat("c", "pricing plans annual", 1), ...FILLER],
    // Jev's chat → goal assignments (what production uses), so the test is about ranking, not keyword matching.
    chatGoals: new Map([["a", "G31"], ["b", "G34"], ["c", "G8"]]),
  });
  const file = (over: Partial<FocusFile> = {}): FocusFile => ({
    version: 1, source: "pen", pickedAt: new Date(NOW - 60 * DAY).toISOString(), confirmedAt: null,
    picks: [{ id: "G8", goalId: "G8" }, { id: "G1", goalId: "G1" }, { id: "G11", goalId: "G11" }], ...over,
  });

  it("follow this week's evidence once a week: stale picks out, active goals in", () => {
    const next = refreshPenPicks(file(), res.top, res.ranked, NOW)!;
    const ids = next.picks.map((p) => p.goalId);
    expect(ids).not.toContain("G1");
    expect(ids).toContain("G31");
    expect(next.previous).toEqual(["G8", "G1", "G11"]);
    expect(Date.parse(next.pickedAt)).toBe(NOW);
  });
  it("wait a week between refreshes", () => {
    expect(refreshPenPicks(file({ pickedAt: new Date(NOW - 2 * DAY).toISOString() }), res.top, res.ranked, NOW)).toBeNull();
  });
  it("never move picks you made or confirmed", () => {
    expect(refreshPenPicks(file({ source: "user" }), res.top, res.ranked, NOW)).toBeNull();
    expect(refreshPenPicks(file({ confirmedAt: new Date(NOW - 30 * DAY).toISOString() }), res.top, res.ranked, NOW)).toBeNull();
  });
});
