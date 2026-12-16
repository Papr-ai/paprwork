/** The host's `commit` is trusted only when it is a full SHA; anything else falls back to the fingerprint. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPublishedAppHead } from "../../../src/gateway/services/cloudSync/trackUpstreamRevision.js";
import { compareTrackHead } from "../../../src/gateway/services/cloudSync/trackPullOnPublishLogic.js";

const SHA = "AbCdEf0123456789abcdef0123456789ABCDEF01";
function hostSays(status: number, body: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
}
afterEach(() => vi.unstubAllGlobals());

describe("fetchPublishedAppHead", () => {
  it("normalises a full SHA to lowercase", async () => {
    hostSays(200, { revision: "r1", commit: SHA });
    expect(await fetchPublishedAppHead("ns", "s")).toEqual({ revision: "r1", commit: SHA.toLowerCase() });
  });
  it.each([["short sha", "abc1234"], ["empty", ""], ["null", null], ["number", 42], ["junk", "not-a-sha"], ["branch name", "main"]])(
    "ignores a %s commit (old host / legacy repo)",
    async (_label, commit) => {
      hostSays(200, { revision: "r1", commit });
      expect(await fetchPublishedAppHead("ns", "s")).toEqual({ revision: "r1", commit: null });
    },
  );
  it("403 / 404 / 500: no answer, never 'behind'", async () => {
    for (const status of [403, 404, 500]) {
      hostSays(status, { revision: "r1", commit: SHA });
      const live = await fetchPublishedAppHead("ns", "s");
      expect(live).toBeNull();
      expect(compareTrackHead({ baseCommit: "0".repeat(40) }, live).behind).toBe(false);
    }
  });
  it("network error: no answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await fetchPublishedAppHead("ns", "s")).toBeNull();
  });
  it("old host (no commit field) on a copy whose fingerprint matches: not behind, even with an old base", async () => {
    hostSays(200, { revision: "d94ca5b7986eae8d" });
    const live = await fetchPublishedAppHead("ns", "s");
    expect(compareTrackHead({ baseCommit: "0".repeat(40), upstreamRevision: "d94ca5b7986eae8d" }, live)).toMatchObject({ behind: false, basis: "revision" });
  });
});
