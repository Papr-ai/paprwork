import { describe, expect, it } from "vitest";
import { forProposeOnlyCopy, type CoordinatorStatusReport } from "./coordinatorStatusReport.js";

const dirty: CoordinatorStatusReport = {
  status: "waiting", waitingReason: "dirty", label: "Changes waiting to publish",
  detail: "App file changes are waiting to publish.", appId: "a1",
};

describe("forProposeOnlyCopy", () => {
  it("replaces 'Changes waiting to publish' with the linked-to-publisher wording", () => {
    expect(forProposeOnlyCopy(dirty)).toEqual({
      status: "idle", label: "Linked to publisher",
      detail: "Edits here go to the owner as a proposal, not Publish", appId: "a1",
    });
  });
  it("leaves failures, uploads and queue states alone", () => {
    const failed: CoordinatorStatusReport = { status: "failed", label: "Publish failed", appId: "a1" };
    const uploading: CoordinatorStatusReport = { status: "uploading", label: "Updating for the web…" };
    const queued: CoordinatorStatusReport = { status: "waiting", waitingReason: "queued", label: "Queued for publish…" };
    expect(forProposeOnlyCopy(failed)).toBe(failed);
    expect(forProposeOnlyCopy(uploading)).toBe(uploading);
    expect(forProposeOnlyCopy(queued)).toBe(queued);
    expect(forProposeOnlyCopy(null)).toBeNull();
  });
});
