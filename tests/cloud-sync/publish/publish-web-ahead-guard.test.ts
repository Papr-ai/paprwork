import { describe, expect, it } from "vitest";
import {
  assertWebNotAheadOfLocal,
  WebAheadOfLocalError,
} from "../../../src/gateway/services/cloudSync/publishWebAheadGuard.js";

const deps = (mode: string | null, status: { upToDate: boolean; checkFailed?: boolean }) => ({
  lineageMode: async () => mode,
  remoteStatus: async () => ({ ...status, remoteCommitSha: "b998d39" }),
});

describe("publish refuses when the web is ahead", () => {
  it("owner copy behind a teammate's merge: refused, even as owner", async () => {
    await expect(
      assertWebNotAheadOfLocal("report", deps(null, { upToDate: false })),
    ).rejects.toBeInstanceOf(WebAheadOfLocalError);
  });

  it("owner copy at the web's version: publishes", async () => {
    await expect(assertWebNotAheadOfLocal("report", deps(null, { upToDate: true }))).resolves.toBeUndefined();
  });

  it("check failed (offline): falls back to the per-file guard", async () => {
    await expect(
      assertWebNotAheadOfLocal("report", deps(null, { upToDate: false, checkFailed: true })),
    ).resolves.toBeUndefined();
  });

  it("installed copy (Admin/Maintainer): its own repo isn't the team's web", async () => {
    await expect(
      assertWebNotAheadOfLocal("adams-copy", deps("track", { upToDate: false })),
    ).resolves.toBeUndefined();
  });
});
