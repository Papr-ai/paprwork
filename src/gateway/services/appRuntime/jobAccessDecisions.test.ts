import { describe, expect, it } from "vitest";
import { jobAuthoringDenial, jobStatusBody, mayReadJobOutput } from "./jobAccessDecisions.js";
import { canMigrateSchema } from "./sqlValidation.js";

const job = { id: "j1", name: "Sync", type: "python", status: "failed", lastRunAt: "t1", completedAt: "t2",
  executionCapability: null, error: "Missing column", lastOutput: "trace", ownerKey: "secret-owner", env: { KEY: "x" } };

describe("/api/jobs/status output gating", () => {
  it("signed-in caller who can read the app gets error and output", () => {
    expect(mayReadJobOutput({ canRead: true }, true)).toBe(true);
    expect(jobStatusBody(job, true)).toMatchObject({ status: "failed", error: "Missing column", lastOutput: "trace" });
  });

  it("anonymous link visitor gets state only", () => {
    expect(mayReadJobOutput({ canRead: true }, false)).toBe(false);
    const body = jobStatusBody(job, false);
    expect(body).not.toHaveProperty("error");
    expect(body).not.toHaveProperty("lastOutput");
    expect(body.status).toBe("failed");
  });

  it("no read access or no access context: no output", () => {
    expect(mayReadJobOutput({ canRead: false }, true)).toBe(false);
    expect(mayReadJobOutput(null, true)).toBe(false);
  });

  it("never leaks internal fields, even with output allowed", () => {
    const body = jobStatusBody(job, true);
    expect(body).not.toHaveProperty("ownerKey");
    expect(body).not.toHaveProperty("env");
  });
});

describe("job authoring and migrate routes by role", () => {
  const a = (mode: string, role?: string, canWrite = true) => ({ mode, role, canWrite, canRead: true });

  it("contributor: reads code (to propose), cannot save or migrate", () => {
    expect(jobAuthoringDenial("get", a("team", "contributor"))).toBeNull();
    expect(jobAuthoringDenial("save", a("team", "contributor"))?.code).toBe("role_cannot_author_jobs");
    expect(canMigrateSchema(a("team", "contributor"))).toBe(false);
  });

  it("viewer: neither reads code nor saves", () => {
    expect(jobAuthoringDenial("get", a("team", "viewer"))?.code).toBe("role_cannot_read_jobs");
    expect(jobAuthoringDenial("save", a("team", "viewer"))?.code).toBe("role_cannot_author_jobs");
  });

  it("owner, teammate without narrower role, and maintainer publish", () => {
    for (const acc of [a("owner"), a("team"), a("team", "maintainer"), a("team", "admin")]) {
      expect(jobAuthoringDenial("get", acc)).toBeNull();
      expect(jobAuthoringDenial("save", acc)).toBeNull();
      expect(canMigrateSchema(acc)).toBe(true);
    }
  });

  it("share links never author, whatever role they carry", () => {
    for (const role of [undefined, "contributor", "maintainer"]) {
      expect(jobAuthoringDenial("get", a("link_read_write", role))).not.toBeNull();
      expect(jobAuthoringDenial("save", a("link_read_write", role))).not.toBeNull();
    }
  });

  it("named maintainer proposes for now (pending Amir's call)", () => {
    expect(jobAuthoringDenial("get", a("people", "maintainer"))).toBeNull();
    expect(jobAuthoringDenial("save", a("people", "maintainer"))).not.toBeNull();
  });
});
