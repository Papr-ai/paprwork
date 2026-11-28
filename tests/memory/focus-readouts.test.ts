/**
 * Readouts: a brief item checked off for a goal snapshots that goal's tracker number; 14 days later
 * Focus shows before → after and whether it worked. No tracker numbers → no readout (never guess).
 */
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { describe, expect, it, vi } from "vitest";

const root = mkdtempSync(path.join(tmpdir(), "focus-readouts-"));
vi.mock("../../src/core/utils/paprRoot.js", () => ({ getPaprWorkspaceDir: () => path.join(root, "workspace") }));

const { recordMetrics } = await import("../../src/gateway/services/focusTrackers.js");
const r = await import("../../src/gateway/services/focusReadouts.js");

const at = (d: string) => new Date(`${d}T12:00:00Z`);

describe("goalIdOf", () => {
  it("takes the title's goal first, then the leaf of the why chain", () => {
    expect(r.goalIdOf("Post the launch thread (G2)", "(G7 → G3 → G1)")).toBe("G2");
    expect(r.goalIdOf("Post the launch thread", "Promised Fri. (G7 → G3 → G1)")).toBe("G7");
    expect(r.goalIdOf("Reply to Dana", "")).toBeNull();
  });
});

describe("verdictOf", () => {
  it("calls ±5% flat and missing numbers no_data", () => {
    expect(r.verdictOf(1000, 3400)).toBe("up");
    expect(r.verdictOf(1000, 1030)).toBe("flat");
    expect(r.verdictOf(1000, 800)).toBe("down");
    expect(r.verdictOf(1000, null)).toBe("no_data");
    expect(r.verdictOf(0, 4)).toBe("up");
  });
});

describe("readout lifecycle", () => {
  it("snapshots the hero metric, is due after 14 days, then closes into the goal's history", async () => {
    await recordMetrics({ goalId: "G2", template: "social-presence", summary: { posts7: 1, impressions7: 1200 } });
    const started = await r.startReadout({ key: "k1", goalId: "G2", title: "Post the launch thread (G2)", now: at("2026-11-01") });
    expect(started).toMatchObject({ metric: "impressions7", label: "Views this week", before: 1200, dueOn: "2026-11-15" });

    expect(await r.dueReadouts(at("2026-11-10"))).toEqual([]);

    await recordMetrics({ goalId: "G2", template: "social-presence", summary: { posts7: 3, impressions7: 3400 } });
    const due = await r.dueReadouts(at("2026-11-15"));
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ before: 1200, after: 3400, verdict: "up" });

    // Shown for 3 days, then closed with its result kept.
    expect(await r.dueReadouts(at("2026-11-18"))).toEqual([]);
    const hist = await r.goalReadouts("G2");
    expect(hist[0]).toMatchObject({ verdict: "up", closedOn: "2026-11-18" });
  });

  it("does nothing for a goal with no tracker numbers", async () => {
    expect(await r.startReadout({ key: "k2", goalId: "G9", title: "Call Justin (G9)" })).toBeNull();
    expect(await r.goalReadouts("G9")).toEqual([]);
  });

  it("undo cancels the readout", async () => {
    await recordMetrics({ goalId: "G4", summary: { mrr: 5000 } });
    await r.startReadout({ key: "k3", goalId: "G4", title: "Send pricing to Dale (G4)", now: at("2026-11-01") });
    await r.cancelReadout("k3");
    expect(await r.goalReadouts("G4")).toEqual([]);
  });
});
