import { describe, expect, it } from "vitest";
import type { McpCaller } from "./auth.js";
import { memoryBuildApi } from "./buildTools.js";
import { memoryAccountApi } from "./accountTools.js";
import { SESSION_LOST, withSessionRetry } from "./sessionRetry.js";

const ok = () => new Response(JSON.stringify({ runId: "r1", chatId: "c", status: "running" }), { status: 200 });
const denied = () => new Response("{}", { status: 401 });

function callerWithRefresh(fresh = "r:new") {
  let refreshed = 0;
  const caller: McpCaller = {
    sessionToken: "r:old",
    userId: "u1",
    subject: "s",
    refresh: async () => {
      refreshed++;
      return { sessionToken: fresh, userId: "u1", subject: "s" };
    },
  };
  return { caller, refreshed: () => refreshed };
}

describe("withSessionRetry", () => {
  it("a replaced session (401) gets a fresh one and the call is retried once", async () => {
    const { caller, refreshed } = callerWithRefresh();
    const sent: string[] = [];
    const res = await withSessionRetry(caller, async (s) => {
      sent.push(s);
      return s === "r:old" ? denied() : ok();
    });
    expect(res.status).toBe(200);
    expect(sent).toEqual(["r:old", "r:new"]);
    expect(refreshed()).toBe(1);
    expect(caller.sessionToken).toBe("r:new");
  });

  it("does not refresh on success or other errors", async () => {
    const { caller, refreshed } = callerWithRefresh();
    expect((await withSessionRetry(caller, async () => new Response("{}", { status: 403 }))).status).toBe(403);
    expect(refreshed()).toBe(0);
  });

  it("a second 401 is returned (no loop)", async () => {
    const { caller, refreshed } = callerWithRefresh();
    let n = 0;
    const res = await withSessionRetry(caller, async () => (n++, denied()));
    expect(res.status).toBe(401);
    expect(n).toBe(2);
    expect(refreshed()).toBe(1);
  });

  it("without refresh (claims bridge) the 401 passes through", async () => {
    const caller: McpCaller = { sessionToken: "r:old", userId: "u1", subject: "s" };
    expect((await withSessionRetry(caller, async () => denied())).status).toBe(401);
  });
});

describe("build and account calls recover from a replaced session", () => {
  it("papr_build_app start retries with the fresh session (2026-12-19)", async () => {
    const { caller } = callerWithRefresh();
    const f = (async (_u: string, init: RequestInit) =>
      (init.headers as Record<string, string>)["X-Session-Token"] === "r:old" ? denied() : ok()) as unknown as typeof fetch;
    const run = await memoryBuildApi("https://m", caller, f).start("build it");
    expect(run.runId).toBe("r1");
  });

  it("still failing after a fresh session: plain message, not 'sign-in expired'", async () => {
    const { caller } = callerWithRefresh();
    const f = (async () => denied()) as unknown as typeof fetch;
    await expect(memoryBuildApi("https://m", caller, f).start("x")).rejects.toThrow(SESSION_LOST);
    await expect(memoryAccountApi("https://m", caller, f).usage()).rejects.toThrow(SESSION_LOST);
  });
});
