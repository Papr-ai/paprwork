/**
 * One record decides whether a collaborator copy is behind the team:
 * baseCommit (the team version it has taken in) + heldFiles (files still
 * waiting on a decision), compared with the team's live commit.
 *
 * Adam (Dec 15): his copy's fingerprint said "current" while its base was an
 * older commit. Every check compared fingerprints, so Get updates, Propose's
 * pull-first and the badge all said "up to date", and Publish then refused
 * with overlaps against changes his copy already had.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "fs";
import * as os from "os";
import * as path from "path";

let appsRoot = "";
const liveHead = vi.hoisted(() => ({ value: null as { revision: string | null; commit: string | null } | null }));
vi.mock("../../../src/core/utils/paprRoot.js", async (orig) => ({
  ...(await orig<object>()),
  getPaprAppsRoot: () => appsRoot,
}));
vi.mock("../../../src/gateway/services/cloudSync/trackUpstreamRevision.js", () => ({
  fetchPublishedAppHead: vi.fn(async () => liveHead.value),
  fetchPublishedAppRevision: vi.fn(async () => liveHead.value?.revision ?? null),
}));
vi.mock("../../../src/gateway/services/appRuntime/cloudPreviewRuntimeAuth.js", () => ({
  buildCloudPreviewAuthHeaders: vi.fn().mockResolvedValue({}),
}));

import { checkPublisherUpstreamRevision } from "../../../src/gateway/services/syncV3/checkPublisherUpstreamRevision.js";
import { compareTrackHead, decideTrackPullAction } from "../../../src/gateway/services/cloudSync/trackPullOnPublishLogic.js";
import { pullPublisherBeforePropose } from "../../../src/gateway/services/cloudSync/proposePullFirst.js";
import { deriveCopyState, resolveCopyBar, type CopyFacts } from "../../../ui/utils/copyState.js";

const OLD = "a".repeat(40);
const LIVE = "b".repeat(40);
const FP = "d94ca5b7986eae8d";

async function writeLineage(appId: string, lineage: Record<string, unknown>) {
  await fs.mkdir(path.join(appsRoot, appId), { recursive: true });
  await fs.writeFile(
    path.join(appsRoot, appId, "papr-cloud-lineage.json"),
    JSON.stringify({
      schemaVersion: "1.2.0",
      lineageId: "l1",
      mode: "track",
      source: { orgId: "o", namespaceId: "ns", userId: "u", appId: "src", slug: "demo" },
      installedAt: "2026-12-01T00:00:00Z",
      ...lineage,
    }),
  );
}

beforeEach(async () => {
  appsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "papr-one-record-"));
  liveHead.value = { revision: FP, commit: LIVE };
});
afterEach(async () => {
  await fs.rm(appsRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("Adam's exact state: fingerprint current, base old", () => {
  const adam = { upstreamRevision: FP, baseCommit: OLD };

  it("the update check says behind (it used to say up to date)", async () => {
    await writeLineage("adam", adam);
    const r = await checkPublisherUpstreamRevision("adam");
    expect(r.publisherUpdatesAvailable).toBe(true);
    expect(r.liveCommit).toBe(LIVE);
    expect(r.baseCommit).toBe(OLD);
  });

  it("Propose's pull-first actually pulls instead of skipping", async () => {
    await writeLineage("adam", adam);
    const syncTrackApp = vi.fn(async () => ({ conflictFiles: [], updatedFiles: ["index.html"], mergedFiles: [] }));
    const res = await pullPublisherBeforePropose("adam", { checkUpstream: checkPublisherUpstreamRevision, syncTrackApp });
    expect(syncTrackApp).toHaveBeenCalledWith("adam");
    expect(res).toBeNull();
  });

  it("auto-pull (when opted in) pulls too", () => {
    expect(
      decideTrackPullAction({ mode: "track", lineage: { ...adam, trackAutoPull: true }, liveRevision: FP, liveCommit: LIVE }),
    ).toEqual({ action: "pull" });
  });

  it("once the pull lands the base on the live commit, the copy is up to date", async () => {
    await writeLineage("adam", { ...adam, baseCommit: LIVE });
    const r = await checkPublisherUpstreamRevision("adam");
    expect(r.publisherUpdatesAvailable).toBe(false);
    expect(r.heldFiles).toEqual([]);
  });
});

describe("the commit decides, the fingerprint doesn't", () => {
  it("a jobs-only publish (fingerprint unchanged, commit moved) is an update", () => {
    const cmp = compareTrackHead({ baseCommit: OLD, upstreamRevision: FP }, { commit: LIVE, revision: FP });
    expect(cmp).toMatchObject({ behind: true, basis: "commit" });
  });

  it("same commit, different fingerprint string format: not an update", () => {
    const cmp = compareTrackHead({ baseCommit: LIVE, upstreamRevision: "older-format" }, { commit: LIVE, revision: FP });
    expect(cmp).toMatchObject({ behind: false, basis: "commit" });
  });

  it("commit comparison ignores case", () => {
    expect(compareTrackHead({ baseCommit: LIVE.toUpperCase() }, { commit: LIVE, revision: null }).behind).toBe(false);
  });

  it("an older install without a recorded base is behind until a pull records it", () => {
    const cmp = compareTrackHead({ upstreamRevision: FP }, { commit: LIVE, revision: FP });
    expect(cmp).toMatchObject({ behind: true, basis: "commit" });
  });

  it("hosts that don't report a commit fall back to the fingerprint", () => {
    expect(compareTrackHead({ baseCommit: OLD, upstreamRevision: FP }, { commit: null, revision: FP })).toMatchObject({
      behind: false,
      basis: "revision",
    });
    expect(compareTrackHead({ baseCommit: OLD, upstreamRevision: FP }, { commit: null, revision: "0000000000000000" }))
      .toMatchObject({ behind: true, basis: "revision" });
  });

  it("nothing reachable: not behind (never a false update)", () => {
    expect(compareTrackHead({ baseCommit: OLD }, null)).toMatchObject({ behind: false, basis: "none" });
  });
});

describe("held files: base is current, some files still need a decision", () => {
  it("reports the files, not an update", async () => {
    await writeLineage("held", { baseCommit: LIVE, heldFiles: { "slides.ts": OLD, "present2.css": OLD } });
    const r = await checkPublisherUpstreamRevision("held");
    expect(r.publisherUpdatesAvailable).toBe(false);
    expect(r.heldFiles).toEqual(["present2.css", "slides.ts"]);
    expect(r.reason).toBe("2 files need your decision");
  });

  it("background auto-pull leaves them for the user", () => {
    expect(
      decideTrackPullAction({
        mode: "track",
        lineage: { baseCommit: LIVE, heldFiles: { "a.ts": OLD }, trackAutoPull: true },
        liveRevision: FP,
        liveCommit: LIVE,
      }),
    ).toEqual({ action: "skip", reason: "needs_decision" });
  });

  it("Keep mine already took the file off the held list: nothing left to decide", async () => {
    await writeLineage("kept", { baseCommit: LIVE });
    const r = await checkPublisherUpstreamRevision("kept");
    expect(r).toMatchObject({ publisherUpdatesAvailable: false, heldFiles: [], reason: "based on the team's latest version" });
  });

  it("paused copies still report what they hold", async () => {
    await writeLineage("paused", {
      baseCommit: OLD,
      heldFiles: { "a.ts": OLD },
      updatesPaused: { reason: "no_access", at: "2026-12-15T00:00:00Z" },
    });
    const r = await checkPublisherUpstreamRevision("paused");
    expect(r.publisherUpdatesAvailable).toBe(false);
    expect(r.heldFiles).toEqual(["a.ts"]);
  });
});

describe("the bar", () => {
  const lineage = {
    mode: "track" as const,
    databasePolicy: "shared" as const,
    sourceAudience: "team" as const,
    source: { slug: "data-room" },
  };
  const facts: CopyFacts = {
    live: true,
    hasLocalEdits: false,
    hasUnproposedEdits: false,
    hasUnpublishedEdits: false,
    publisherAhead: false,
    pullState: "idle",
    lastPublishFailed: false,
    proposal: "none",
    busy: false,
  };
  const chipFor = (f: Partial<CopyFacts>) => resolveCopyBar(deriveCopyState(lineage, { ...facts, ...f })).chip;

  it("held files show as a decision, not 'up to date'", () => {
    expect(chipFor({ heldFiles: 3 })).toMatchObject({ label: "3 files need your decision", action: "get_updates", verb: "Decide" });
    expect(chipFor({ heldFiles: 1 }).label).toBe("1 file needs your decision");
  });

  it("a newer team version wins over held files (one Get updates covers both)", () => {
    expect(chipFor({ heldFiles: 2, publisherAhead: true }).label).toBe("Publisher has updates");
  });

  it("nothing held, nothing newer: same as the team's app", () => {
    expect(chipFor({ heldFiles: 0 }).label).toBe("Same as the team's app");
  });
});
