/** Roles plan: publisher hears about (and pulls) a Maintainer's merge. */
import { describe, expect, it } from "vitest";

import {
  latestMerges,
  mergedSourceAppIds,
  noticeForEvent,
  pollProposalEvents,
  type ProposalEvent,
} from "../../../src/gateway/services/cloudSync/proposalEvents.js";

const merged = (over: Partial<ProposalEvent> = {}): ProposalEvent => ({
  id: "e1",
  seq: 1,
  type: "proposal.merged",
  role: "owner",
  requestId: "cr-1",
  sourceAppId: "src-app",
  sourceSlug: "spike-lab-2",
  installedAppId: "copy-app",
  title: "Fix chart labels",
  detail: { publishedDirectly: true },
  createdAt: "2026-10-08T00:00:00Z",
  ...over,
});

describe("proposal.merged", () => {
  it("does not notify (v9: the status dialog says who published)", () => {
    expect(noticeForEvent(merged())).toBeNull();
    expect(noticeForEvent(merged({ detail: {} }))).toBeNull();
  });

  it("keeps the latest merge per app with who did it", () => {
    const out = latestMerges([
      merged({ actorUserId: "maya", createdAt: "2026-10-08T00:00:00Z" }),
      merged({ id: "e2", actorUserId: "shawkat", title: "Newer", createdAt: "2026-10-09T00:00:00Z", detail: {} }),
    ]);
    expect(out).toEqual([
      { appId: "src-app", actorUserId: "shawkat", title: "Newer", publishedDirectly: false, at: "2026-10-09T00:00:00Z" },
    ]);
  });

  it("only owner-side merged events trigger a pull", () => {
    expect(
      mergedSourceAppIds([merged(), merged({ id: "e2", role: "contributor" }), merged({ id: "e3", type: "proposal.received" })]),
    ).toEqual(["src-app"]);
  });

  it("poll hands merged apps to onMerged", async () => {
    const pulled: string[][] = [];
    const n = await pollProposalEvents("/tmp/papr-test-nonexistent", "u1", {
      fetchEvents: async () => ({ events: [merged()], cursor: "1" }),
      onRefresh: () => undefined,
      onNotify: () => undefined,
      onMerged: (ids) => pulled.push(ids),
      recordMerges: async () => undefined,
    }).catch(() => -1);
    expect(n).toBe(1);
    expect(pulled).toEqual([["src-app"]]);
  });
});

describe("merge while this copy has unsent edits (E2E #755)", () => {
  it("still asks for a database pull of the app's linked databases", async () => {
    const src = await import("node:fs").then((f) => f.readFileSync(
      new URL("../../../src/gateway/services/cloudSync/proposalEvents.ts", import.meta.url), "utf8"));
    const branch = src.slice(src.indexOf("if (await hasUnpublishedLocalEdits(id))"), src.indexOf("const { followUpContributeApprove }"));
    expect(branch).toContain("await pullLinkedDatabases(id)");
    expect(branch.indexOf("pullLinkedDatabases")).toBeLessThan(branch.indexOf("return;"));
  });
});
