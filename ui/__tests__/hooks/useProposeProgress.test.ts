import { describe, expect, it } from "vitest";
import { formatProposeProgress, proposeProgressPercent } from "../../hooks/useProposeProgress";

describe("propose progress view", () => {
  it("formats a step line", () => {
    expect(formatProposeProgress({ step: 5, total: 6, label: "Uploading…", percent: 45 })).toBe(
      "Step 5 of 6 · Uploading… 45%",
    );
    expect(formatProposeProgress({ step: 2, total: 6, label: "Downloading…" })).toBe(
      "Step 2 of 6 · Downloading…",
    );
  });
  it("fills the bar across all steps", () => {
    expect(proposeProgressPercent({ step: 1, total: 6, label: "" })).toBe(0);
    expect(proposeProgressPercent({ step: 5, total: 6, label: "", percent: 50 })).toBe(75);
    expect(proposeProgressPercent({ step: 6, total: 6, label: "", percent: 100 })).toBe(100);
  });
});
