import { describe, expect, it } from "vitest";
import { previewStrip, type PreviewStripInput } from "../../utils/previewStrip";

const base: PreviewStripInput = { view: "preview", previewEmpty: false, previewAction: "propose", tryingTitle: null };

describe("previewStrip", () => {
  it("Preview with changes says sample data and links to Live", () => {
    expect(previewStrip(base)).toEqual({
      kind: "preview", lead: "Preview", text: "Sample data. Nothing here is saved.",
      action: { label: "See Live app and data", to: "live" },
    });
  });

  it("trying a proposal names it", () => {
    expect(previewStrip({ ...base, previewEmpty: true, tryingTitle: "Add Priority" })?.lead).toBe("Add Priority");
  });

  it("nothing in Preview (Same as Live): no strip in either view", () => {
    expect(previewStrip({ ...base, previewEmpty: true })).toBeNull();
    expect(previewStrip({ ...base, view: "live", previewEmpty: true })).toBeNull();
  });

  it("Live with changes waiting says where they are, and opens Preview", () => {
    const live = { ...base, view: "live" as const };
    expect(previewStrip(live)?.text).toBe("You're seeing the team's version. Your changes are in Preview, not proposed yet.");
    expect(previewStrip({ ...live, previewAction: "view_proposal" })?.text).toContain("waiting for review");
    expect(previewStrip({ ...live, previewAction: "publish" })?.text).toContain("not published yet");
    expect(previewStrip(live)?.action).toEqual({ label: "Open Preview", to: "preview" });
  });
});
