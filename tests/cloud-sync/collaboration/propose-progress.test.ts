import { describe, expect, it } from "vitest";
import {
  gitPushPercent,
  parseGitProgressLine,
} from "../../../src/gateway/services/cloudSync/proposeProgress.js";
import { estimatePublishParts } from "../../../src/gateway/services/syncV3/pushAppWriterOpsCore.js";

describe("propose progress", () => {
  it("parses git push progress lines", () => {
    expect(parseGitProgressLine("Writing objects:  45% (120/266), 3.1 MiB | 2 MiB/s")).toEqual({
      phase: "writing",
      percent: 45,
    });
    expect(parseGitProgressLine("Compressing objects: 100% (12/12), done.")).toEqual({
      phase: "compressing",
      percent: 100,
    });
    expect(parseGitProgressLine("remote: Resolving deltas")).toBeNull();
  });

  it("maps compress to the first 20% and write to the rest", () => {
    expect(gitPushPercent("compressing", 100)).toBe(20);
    expect(gitPushPercent("writing", 0)).toBe(20);
    expect(gitPushPercent("writing", 100)).toBe(100);
    expect(gitPushPercent("counting", 80)).toBe(0);
  });
});

describe("estimatePublishParts", () => {
  it("estimates remaining 6MB parts from the last part's size", () => {
    // 1 part sent with 10 files, 35 still waiting -> 4 more -> 5 total.
    expect(estimatePublishParts(1, 35, 10)).toBe(5);
  });
  it("always shows at least the next part", () => {
    expect(estimatePublishParts(3, 1, 50)).toBe(4);
    expect(estimatePublishParts(1, 5, 0)).toBe(6);
  });
  it("never exceeds the round cap", () => {
    expect(estimatePublishParts(1, 10_000, 1)).toBe(12);
  });
});
