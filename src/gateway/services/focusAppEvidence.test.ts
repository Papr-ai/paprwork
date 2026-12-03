import { describe, expect, it } from "vitest";
import { workedInFromCalls, workedInLine } from "./focusAppEvidence.js";

const APP = "38432099-aa17-42ca-9b9f-9603a258b0f4";
const call = (name: string, appId: string | null, path: string | null = null) => ({ name, appId, path });

describe("workedInFromCalls", () => {
  it("counts edits, not reads or job runs", () => {
    const r = workedInFromCalls([
      call("edit_app_file", APP),
      call("read_app_file", "601d4b41-7e08-44b0-ae80-cb31ee245725"),
      call("run_job", null),
    ]);
    expect(r).toEqual({ appIds: [APP], repos: [] });
  });

  it("finds the app or repo behind a written path", () => {
    expect(workedInFromCalls([call("edit_file", null, `/Users/x/Papr/apps/${APP}/a.ts`)]).appIds).toEqual([APP]);
    expect(workedInFromCalls([call("edit_file", null, "/Users/x/Documents/GitHub/paprwork/src/a.ts")]).repos).toEqual(["paprwork"]);
  });

  it("ignores empty calls", () => {
    expect(workedInFromCalls([call("write_file", null, null)])).toEqual({ appIds: [], repos: [] });
  });
});

describe("workedInLine", () => {
  it("names apps and repos, and is empty when nothing changed", () => {
    expect(workedInLine([APP], ["paprwork"], new Map([[APP, "Release Desk"]]))).toBe("Worked in: apps Release Desk; repos paprwork");
    expect(workedInLine([], [], new Map())).toBe("");
  });
});
