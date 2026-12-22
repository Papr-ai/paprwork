/** #1254: a plan change or credit purchase reaches the desktop as billing.changed, not after a 10-min wait. */
import { afterEach, describe, expect, it } from "vitest";

import {
  defaultBillingChanged,
  pollProposalEvents,
  type ProposalEvent,
} from "../../../src/gateway/services/cloudSync/proposalEvents.js";
import { isPaprCreditsOut, setPaprCreditsOut } from "../../../src/core/utils/paprQuota.js";

const ev = (type: string, id = `e-${type}`): ProposalEvent => ({
  id,
  seq: 1,
  type,
  role: "member",
  requestId: "org-1",
  createdAt: "2026-12-22T00:00:00Z",
});

const quiet = {
  onRefresh: () => undefined,
  onNotify: () => undefined,
  onMerged: () => undefined,
  recordMerges: async () => undefined,
  onCollab: async () => undefined,
  onOwnAccepted: async () => undefined,
  onDecided: async () => undefined,
};

afterEach(() => setPaprCreditsOut(false));

describe("billing.changed", () => {
  it("runs the billing handler once per batch", async () => {
    let calls = 0;
    const n = await pollProposalEvents("/tmp/papr-test-nonexistent", "u-billing-1", {
      ...quiet,
      fetchEvents: async () => ({ events: [ev("billing.changed", "a"), ev("billing.changed", "b")], cursor: "1" }),
      onBillingChanged: () => { calls++; },
    });
    expect(n).toBe(2);
    expect(calls).toBe(1);
  });

  it("other events leave billing alone", async () => {
    let calls = 0;
    await pollProposalEvents("/tmp/papr-test-nonexistent", "u-billing-2", {
      ...quiet,
      fetchEvents: async () => ({ events: [ev("proposal.received")], cursor: "1" }),
      onBillingChanged: () => { calls++; },
    });
    expect(calls).toBe(0);
  });

  it("the default handler clears the credits-out flag straight away", async () => {
    setPaprCreditsOut(true);
    expect(isPaprCreditsOut()).toBe(true);
    defaultBillingChanged();
    await new Promise((r) => setTimeout(r, 50));
    expect(isPaprCreditsOut()).toBe(false);
  });
});
