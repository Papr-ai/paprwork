/**
 * Cloud app host decisions for jobs, kept pure so they're tested without the host.
 * Roles live in sqlValidation.ts; this maps them onto routes and response bodies.
 */
import { canPublishJobs, canReadJobCode } from "./sqlValidation.js";

type Access = { mode: string; role?: string; canWrite: boolean; canRead: boolean };

/** Error/output only for a signed-in caller who can read the app. Never anonymous links. */
export function mayReadJobOutput(access: Pick<Access, "canRead"> | null, loggedIn: boolean): boolean {
  return Boolean(access?.canRead) && loggedIn;
}

/** /api/jobs/status body: fixed fields, plus error/output when allowed. */
export function jobStatusBody(job: Record<string, unknown>, withOutput: boolean): Record<string, unknown> {
  const { id, name, type, status, lastRunAt, completedAt, executionCapability, lastOutput, error } = job;
  return {
    id, name, type, status, lastRunAt, completedAt, executionCapability,
    ...(withOutput && error ? { error } : {}),
    ...(withOutput && lastOutput ? { lastOutput } : {}),
  };
}

export type AuthoringDenial = { error: string; code: string };

/** null = allowed. get = read job code (contributors may, to propose); save = publish. */
export function jobAuthoringDenial(op: "get" | "save", access: Access): AuthoringDenial | null {
  if (op === "get") {
    return canReadJobCode(access) ? null : {
      error: "Only the app's owner, team, contributors and maintainers can see job code.",
      code: "role_cannot_read_jobs",
    };
  }
  return canPublishJobs(access) ? null : {
    error: "Only the owner, team or a maintainer can change jobs on the live app. Contributors change them in Papr Work and propose them.",
    code: "role_cannot_author_jobs",
  };
}
