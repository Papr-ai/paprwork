import { describe, expect, it } from "vitest";
import { workedInFromToolCalls, workedInLine } from "./focusAppEvidence.js";

const APP = "38432099-aa17-42ca-9b9f-9603a258b0f4";
const call = (name: string, args: Record<string, unknown>) => JSON.stringify([{ name, args }]);

describe("workedInFromToolCalls", () => {
  it("counts edits and job runs, not reads", () => {
    const r = workedInFromToolCalls([
      call("edit_app_file", { appId: APP, filename: "a.ts" }),
      call("read_app_file", { appId: "601d4b41-7e08-44b0-ae80-cb31ee245725", filename: "a.ts" }),
    ]);
    expect(r.appIds).toEqual([APP]);
  });

  it("finds the repo behind an edit_file path", () => {
    const r = workedInFromToolCalls([call("edit_file", { path: "/Users/x/Documents/GitHub/paprwork/src/a.ts" })]);
    expect(r.repos).toEqual(["paprwork"]);
  });

  it("ignores bad JSON and nulls", () => {
    expect(workedInFromToolCalls([null, "not json", "{}"])).toEqual({ appIds: [], repos: [] });
  });
});

describe("workedInLine", () => {
  it("names apps and repos, and is empty when nothing changed", () => {
    expect(workedInLine([APP], ["paprwork"], new Map([[APP, "Release Desk"]]))).toBe("Worked in: apps Release Desk; repos paprwork");
    expect(workedInLine([], [], new Map())).toBe("");
  });
});
