/** Background Accept: the approver hears live / failed, and their app pulls the merge. */
import { describe, expect, it, vi } from "vitest";

import {
  mergedSourceAppIds,
  noticeForEvent,
  pollProposalEvents,
  pollUntilPublished,
  publishSettled,
  type ProposalEvent,
} from "../../../src/gateway/services/cloudSync/proposalEvents.js";

const ev = (over: Partial<ProposalEvent> = {}): ProposalEvent => ({
  id: "e1",
  seq: 1,
  type: "proposal.published",
  role: "owner",
  requestId: "cr-1",
  sourceAppId: "src-app",
  sourceSlug: "tasks",
  installedAppId: "copy-app",
  title: "Priority",
  detail: {},
  createdAt: "2026-11-29T00:00:00Z",
  ...over,
});

describe("proposal.published / publish_failed", () => {
  it("notices: live is FYI, failed is priority with the reason", () => {
    expect(noticeForEvent(ev())).toMatchObject({ title: "Priority is live", appId: "src-app", requestId: "cr-1" });
    expect(noticeForEvent(ev())?.level).toBeUndefined();
    const failed = noticeForEvent(ev({ type: "proposal.publish_failed", detail: { reason: "UNIQUE constraint failed" } }));
    expect(failed).toMatchObject({ level: "priority", appId: "src-app" });
    expect(failed?.title).toContain("Couldn't publish");
    expect(failed?.body).toContain("Nothing was published");
    expect(failed?.body).toContain("UNIQUE constraint failed");
  });

  it("published pulls the approver's app like a teammate's merge; failed doesn't", () => {
    expect(mergedSourceAppIds([ev()])).toEqual(["src-app"]);
    expect(mergedSourceAppIds([ev({ type: "proposal.publish_failed" })])).toEqual([]);
  });

  it("publishSettled matches only this request's outcome", () => {
    expect(publishSettled([ev()], "cr-1")).toBe(true);
    expect(publishSettled([ev({ type: "proposal.publish_failed" })], "cr-1")).toBe(true);
    expect(publishSettled([ev({ requestId: "cr-2" })], "cr-1")).toBe(false);
    expect(publishSettled([ev({ type: "proposal.accepted" })], "cr-1")).toBe(false);
  });

  it("fast poll stops once the outcome arrives", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const poll = async (dir: string, user: string) => {
        calls += 1;
        // Second read brings the outcome (runs the real poll so the settle is recorded).
        const events = calls === 2 ? [ev()] : [];
        return pollProposalEvents(dir, user, {
          fetchEvents: async () => ({ events, cursor: "" }),
          onRefresh: () => undefined,
          onNotify: () => undefined,
          onMerged: () => undefined,
          recordMerges: async () => undefined,
        });
      };
      pollUntilPublished("/tmp/papr-test-nonexistent", "u1", "cr-1", { everyMs: 10, poll });
      for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(10);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
