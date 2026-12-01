/**
 * Weekly review: Pen prepares moved / results / stuck / new from what Focus already has. Goals with no
 * tracker numbers are listed as unmeasured (asked, never scored). Nothing to review → offer to skip.
 */
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

const root = mkdtempSync(path.join(tmpdir(), "focus-review-"));
vi.mock("../../src/core/utils/paprRoot.js", () => ({ getPaprWorkspaceDir: () => path.join(root, "workspace") }));
const w = await import("../../src/gateway/services/focusWeeklyReview.js");

const MON = Date.parse("2026-11-30T15:00:00Z"); // a Monday
const DAY = 86_400_000;
const g = (id: string, title: string, sig: Record<string, unknown> = {}, tracker?: unknown) =>
  ({ id, title, origin: "identity", why: "", score: 0, signals: { chats30: 0, hours7: 0, hours30: 0, logDays: 0, openTasks: 0, appsOpened: 0, ...sig }, tracker }) as never;
const base = { version: 1 as const, cadence: "weekly" as const, day: 1, history: [] };

describe("schedule", () => {
  it("weekly on Monday: due with no history, not again until next Monday", () => {
    expect(w.schedule(base, MON).due).toBe(true);
    const done = { ...base, history: [{ on: "2026-11-30", kept: [] }] };
    expect(w.schedule(done, MON + DAY).due).toBe(false);
    expect(w.schedule(done, MON + 7 * DAY).due).toBe(true);
  });
  it("every two weeks skips a Monday; off is never due", () => {
    const done = { ...base, cadence: "biweekly" as const, history: [{ on: "2026-11-30", kept: [] }] };
    expect(w.schedule(done, MON + 7 * DAY).due).toBe(false);
    expect(w.schedule(done, MON + 14 * DAY).due).toBe(true);
    expect(w.schedule({ ...base, cadence: "off" }, MON).due).toBe(false);
  });
});

describe("prepare", () => {
  const tracked = { status: "active", metrics: { summary: { impressions7: 3400 } } };
  const state = {
    three: [g("G8", "Update pricing plans", { hours7: 4 }), g("G2", "Grow LinkedIn presence", { hours7: 1 }, tracked), g("G1", "Ship platform v2", { stale: true })],
    candidates: [g("G31", "PR review quality checks", { hours7: 8 }), g("G40", "Old idea", { stale: true })],
  };
  const r = w.prepare(base, state, [{ key: "k", goalId: "G2", title: "Post thread", metric: "impressions7", label: "Views", before: 1200, after: 3400, verdict: "up", doneOn: "2026-11-10", dueOn: "2026-11-24", closedOn: "2026-11-27" }], new Map([["G8", 2]]), MON);

  it("moved, results, stuck and new, each from real signals", () => {
    expect(r.moved.map((x) => x.goalId)).toEqual(["G8", "G2"]);
    expect(r.moved[0].done).toBe(2);
    expect(r.results).toHaveLength(1);
    expect(r.stuck.map((x) => x.goalId)).toEqual(["G1", "G40"]);
    expect(r.fresh.map((x) => x.goalId)).toEqual(["G31"]);
    expect(r.quiet).toBe(false);
  });
  it("goals without tracker numbers are unmeasured: asked, never scored", () => {
    expect(r.unmeasured.map((x) => x.goalId)).toEqual(["G8", "G1"]);
  });
  it("nothing moved, stuck or new: quiet, so the review offers to skip", () => {
    const q = w.prepare(base, { three: [g("G8", "Update pricing plans")], candidates: [] }, [], new Map(), MON);
    expect(q.quiet).toBe(true);
  });
});

describe("settings + finish", () => {
  it("saves cadence and keeps your answers as yours", async () => {
    await w.setReviewSettings({ cadence: "biweekly", day: 2, calendar: "declined" });
    const f = await w.finishReview({ kept: ["G8"], closed: ["G1"], selfReports: { G8: "yes", G1: "bogus" as never } }, MON);
    expect(f).toMatchObject({ cadence: "biweekly", day: 2, calendar: "declined" });
    expect(f.history.at(-1)).toMatchObject({ on: "2026-11-30", kept: ["G8"], closed: ["G1"], selfReports: { G8: "yes" } });
  });
});

describe("review dates are local", () => {
  const tz = process.env.TZ;
  afterEach(() => { process.env.TZ = tz; });
  it("US evening: a Friday review lands on Friday; one done today isn't due again until next Friday", () => {
    process.env.TZ = "America/Los_Angeles";
    const satEvening = Date.parse("2026-11-29T02:30:00Z"); // Sat Nov 28, 6:30pm PST
    const fri = { ...base, day: 5 };
    expect(w.schedule(fri, satEvening).nextOn).toBe("2026-11-27");
    const done = { ...fri, history: [{ on: "2026-11-28", kept: [], closed: [], selfReports: {} }] };
    // The next review is a Friday (the day it actually comes up), not "7 days later" (a Saturday).
    expect(w.schedule(done, satEvening)).toMatchObject({ due: false, nextOn: "2026-12-04" });
    expect(w.schedule(done, Date.parse("2026-12-04T20:00:00Z")).due).toBe(true); // Fri Dec 4, noon PST
  });
  it("changing the review day moves the next date to that weekday", () => {
    process.env.TZ = "America/Los_Angeles";
    const satEvening = Date.parse("2026-11-29T02:30:00Z"); // Sat Nov 28
    const skipped = { ...base, day: 1, history: [{ on: "2026-11-28", kept: [], closed: [], selfReports: {}, skipped: true }] };
    const s = w.schedule(skipped, satEvening);
    expect(s).toMatchObject({ due: false, nextOn: "2026-12-07" }); // Monday, not Sat Dec 5
    expect(new Date(`${s.nextOn}T12:00:00Z`).getUTCDay()).toBe(1);
    expect(w.schedule(skipped, Date.parse("2026-12-07T18:00:00Z")).due).toBe(true); // Mon Dec 7
    expect(w.schedule(skipped, Date.parse("2026-11-30T18:00:00Z")).due).toBe(false); // Mon Nov 30: too soon
    for (let d = 0; d < 7; d++) {
      const next = w.schedule({ ...skipped, day: d }, satEvening).nextOn!;
      expect(new Date(`${next}T12:00:00Z`).getUTCDay()).toBe(d);
    }
  });
  it("far-east morning: a Monday review is due on local Monday", () => {
    process.env.TZ = "Pacific/Auckland";
    const monMorning = Date.parse("2026-11-29T20:00:00Z"); // Mon Nov 30, 9am NZDT
    expect(w.schedule(base, monMorning)).toMatchObject({ due: true, nextOn: "2026-11-30" });
  });
});

