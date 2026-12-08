import { describe, expect, it } from "vitest";
import { MCP_INSTRUCTIONS, openText } from "./server.js";

describe("Claude reads app data itself, not from the card", () => {
  it("papr_open_app tells Claude the card is for the user and how to read the data", () => {
    const t = openText("Release Desk", "Releases", "release-desk");
    expect(t).toContain("Showing Release Desk · Releases to the user.");
    expect(t).toContain("can't see the card");
    expect(t).toContain('papr_db_query (slug "release-desk")');
    expect(openText("Release Desk", undefined, "release-desk")).toContain("Opened Release Desk from Papr.");
  });
  it("server instructions name the data tools", () => {
    for (const tool of ["papr_db_schema", "papr_db_query", "papr_db_read", "papr_run_read_action", "papr_list_jobs"]) {
      expect(MCP_INSTRUCTIONS).toContain(tool);
    }
  });
});
