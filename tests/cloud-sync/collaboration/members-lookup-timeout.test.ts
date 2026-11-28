import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/gateway/utils/keyResolver.js", () => ({ getApiKey: async () => "r:session" }));
vi.mock("../../../src/gateway/utils/paprGatewayProfile.js", () => ({ getPaprWorkspaceId: () => "ws1" }));
vi.mock("../../../src/core/utils/paprWorkspace.js", () => ({ readActiveWorkspacePointer: () => null }));

import { fetchWorkspaceMembers, WORKSPACE_MEMBERS_TIMEOUT_MS } from "../../../src/core/utils/paprWorkspaceTeam.js";
import {
  enrichIncomingChangeRequestsBody,
  resetContributorMemberCache,
} from "../../../src/gateway/services/changeRequestContributorEnrich.js";

/** A team platform that never answers, but honours abort like real fetch. */
function hangingFetch() {
  return vi.fn((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")));
    }),
  );
}

describe("workspace members lookup can't hang proposal lists", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => resetContributorMemberCache());
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.useRealTimers();
  });

  it("fetchWorkspaceMembers passes a timeout signal", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ members: [] }), { status: 200 }));
    globalThis.fetch = f as unknown as typeof fetch;
    await fetchWorkspaceMembers("r:session", "ws1");
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(WORKSPACE_MEMBERS_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("a hung platform: the list comes back without names, then skips the lookup for a while", async () => {
    const f = hangingFetch();
    globalThis.fetch = f as unknown as typeof fetch;
    const body = { requests: [{ id: "1", sourceAppId: "a", installedAppId: "b", status: "pending", title: "t" }] };
    const t0 = Date.now();
    const out = (await enrichIncomingChangeRequestsBody(body)) as { requests: unknown[] };
    expect(out.requests).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(WORKSPACE_MEMBERS_TIMEOUT_MS + 2_000);
    expect(f).toHaveBeenCalledTimes(1);
    // Second list right after: no second wait on the dead platform.
    const t1 = Date.now();
    await enrichIncomingChangeRequestsBody(body);
    expect(Date.now() - t1).toBeLessThan(200);
    expect(f).toHaveBeenCalledTimes(1);
  }, 15_000);
});
