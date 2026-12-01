/**
 * Regression: concurrent app-host requests for the same db token each called
 * the memory server (no in-flight sharing). On Dec 1 a handful of page loads
 * became ~2,600 db-token calls in 35s and tripped the memory rate limit.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  fetchRuntimeDbToken,
  flushDbTokenTally,
  resetDbTokenInflightForTests,
} from "../../src/gateway/services/appRuntime/memoryRuntimeClient.js";
import { resetDbTokenCacheForTests } from "../../src/gateway/services/appRuntime/dbTokenRuntimeCache.js";

const auth = { namespaceId: "ns1", slug: "data-room", sessionToken: "s1" };

function ok() {
  return new Response(
    JSON.stringify({ tursoUrl: "libsql://x", authToken: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
    { status: 200 },
  );
}

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  process.env.PAPR_CLOUD_APP_HOST_KEY = "test-host-key";
  resetDbTokenCacheForTests();
  resetDbTokenInflightForTests();
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fetchRuntimeDbToken in-flight sharing", () => {
  test("20 concurrent callers for the same token make one memory call", async () => {
    let release!: () => void;
    fetchSpy.mockImplementation(() => new Promise<Response>((r) => { release = () => r(ok()); }));
    const calls = Array.from({ length: 20 }, () => fetchRuntimeDbToken(auth, "db1"));
    await Promise.resolve();
    release();
    const out = await Promise.all(calls);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(out.every((b) => b.authToken === "t")).toBe(true);
  });

  test("different databases or scopes are not merged", async () => {
    fetchSpy.mockImplementation(async () => ok());
    await Promise.all([
      fetchRuntimeDbToken(auth, "db1"),
      fetchRuntimeDbToken(auth, "db2"),
      fetchRuntimeDbToken(auth, "db1", { tables: ["a"], mode: "read" } as never),
      fetchRuntimeDbToken({ ...auth, sessionToken: "s2" }, "db1"),
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  test("a failure is shared by waiters but not remembered", async () => {
    let release!: () => void;
    fetchSpy.mockImplementationOnce(() => new Promise<Response>((r) => { release = () => r(new Response("slow down", { status: 429 })); }));
    const a = fetchRuntimeDbToken(auth, "db1");
    const b = fetchRuntimeDbToken(auth, "db1");
    await Promise.resolve();
    release();
    await expect(a).rejects.toThrow(/429/);
    await expect(b).rejects.toThrow(/429/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The very next request asks again — no negative caching.
    fetchSpy.mockImplementationOnce(async () => ok());
    await expect(fetchRuntimeDbToken(auth, "db1")).resolves.toMatchObject({ authToken: "t" });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test("tally names the app and database, never the session", async () => {
    let release!: () => void;
    fetchSpy.mockImplementation(() => new Promise<Response>((r) => { release = () => r(ok()); }));
    const calls = [fetchRuntimeDbToken(auth, "db1"), fetchRuntimeDbToken(auth, "db1")];
    await Promise.resolve();
    release();
    await Promise.all(calls);
    const line = flushDbTokenTally()!;
    expect(line).toContain("ns1/data-room db=db1 fetched=1 shared=1 failed=0");
    expect(line).not.toContain("s1|");
    expect(line).not.toContain("test-host-key");
  });
});
