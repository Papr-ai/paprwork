import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoticeService, onNoticeMarked, type NoticeMarkChange, type RemoteNotice } from "./NoticeService.js";
import { settleProposalNotices, staleProposalKeys } from "./settleProposalNotices.js";

const proposals = { type: "platform" as const, id: "proposals", name: "Proposals" };
const received = (id: string, over: Partial<RemoteNotice> = {}): RemoteNotice => ({
  key: `proposal:${id}`, kind: "proposal.received", type: "condition", level: "priority",
  title: "Dale proposed changes to gtm-gap-audit-report", source: proposals,
  owner: { kind: "app", id: "app-1", name: "Report" }, state: "open", updatedAt: "2026-12-16T00:45:18Z", ...over,
});

describe("settleProposalNotices", () => {
  let dir: string;
  let svc: NoticeService;
  let marks: NoticeMarkChange[];
  let off: () => void;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "settle-proposals-"));
    svc = new NoticeService(path.join(dir, "notices.db"));
    marks = [];
    off = onNoticeMarked((m) => marks.push(m));
  });
  afterEach(() => { off(); svc.close(); rmSync(dir, { recursive: true, force: true }); });

  const deps = (status: Record<string, string>, calls = { n: 0 }) => ({
    listOpen: () => svc.listOpen(),
    resolve: (k: string) => svc.resolve(k),
    fetchStatuses: async () => { calls.n++; return new Map(Object.entries(status)); },
  });

  it("closes notices for decided proposals and marks them done on the server", async () => {
    for (const id of ["rejected-1", "approved-1", "superseded-1", "pending-1", "preparing-1"]) svc.applyRemote(received(id));
    const closed = await settleProposalNotices(deps({
      "rejected-1": "rejected", "approved-1": "approved", "superseded-1": "superseded",
      "pending-1": "pending", "preparing-1": "preparing",
    }));
    expect([...closed].sort()).toEqual(["proposal:approved-1", "proposal:rejected-1", "proposal:superseded-1"]);
    expect(svc.listOpen().map((n) => n.key).sort()).toEqual(["proposal:pending-1", "proposal:preparing-1"]);
    expect(marks.flatMap((m) => (m.state === "done" ? m.keys : [])).sort()).toEqual([...closed].sort());
  });

  it("keeps a notice whose proposal the server didn't report", async () => {
    svc.applyRemote(received("unknown-1"));
    expect(await settleProposalNotices(deps({}))).toEqual([]);
    expect(svc.listOpen()).toHaveLength(1);
  });

  it("closes a contributor's needs-update once decided; leaves other notices alone", async () => {
    svc.applyRemote(received("p2", { kind: "proposal.needs_update", title: "Your proposal needs an update" }));
    svc.applyRemote(received("p3", { key: "proposal.merged:p3", kind: "proposal.merged", type: "event", level: "fyi" }));
    const closed = await settleProposalNotices(deps({ p2: "abandoned", p3: "approved" }));
    expect(closed).toEqual(["proposal:p2"]);
    expect(svc.listOpen().map((n) => n.key)).toEqual(["proposal.merged:p3"]);
  });

  it("skips the network when no proposal notice is open", async () => {
    const calls = { n: 0 };
    expect(await settleProposalNotices(deps({}, calls))).toEqual([]);
    expect(calls.n).toBe(0);
  });

  it("legacy desktop proposal notices: closes the blue one, leaves FYI to expire", () => {
    const open = [
      { ...received("a"), kind: "proposal", level: "priority" },
      { ...received("b"), kind: "proposal", level: "fyi" },
    ] as unknown as Parameters<typeof staleProposalKeys>[0];
    expect(staleProposalKeys(open, new Map([["a", "approved"], ["b", "approved"]]))).toEqual(["proposal:a"]);
  });
});
