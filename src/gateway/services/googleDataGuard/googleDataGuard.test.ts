import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyGoogleDataRoute } from "./policy.js";
import {
  checkTrainingCached,
  clearTrainingCheckCache,
  setTrainingCheckCacheFileForTests,
  setClaudeCliTokenReaderForTests,
  setTrainingCheckFetchForTests,
} from "./trainingCheck.js";
import { chatHasGoogleData, markChatHasGoogleData, setGoogleDataChatsFileForTests } from "./googleDataChats.js";
import { decideGoogleDataAccess } from "./index.js";

type Reply = { status?: number; body: unknown };
function fakeFetch(routes: Record<string, Reply>, seen: string[] = []) {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const hit = Object.entries(routes).find(([k]) => url.includes(k));
    if (!hit) throw new Error(`unexpected ${url}`);
    const { status = 200, body } = hit[1];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

/** A JWT whose payload carries a ChatGPT plan, enough for readChatGptPlanType. */
function chatgptToken(plan: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_plan_type: plan, chatgpt_account_id: "acct_1" } })}.sig`;
}

beforeEach(() => {
  setClaudeCliTokenReaderForTests(async () => null);
  setTrainingCheckCacheFileForTests(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gtc-")), "c.json"));
});
afterEach(() => {
  setTrainingCheckFetchForTests(null);
  setClaudeCliTokenReaderForTests(null);
});

describe("classifyGoogleDataRoute", () => {
  it.each([
    [{ provider: "openai", usePaprProxy: true }, "allowed"],
    [{ provider: "openrouter", usePaprProxy: true }, "allowed"],
    [{ provider: "moonshot", usePaprProxy: true }, "allowed"],
    [{ provider: "zai", usePaprProxy: true }, "allowed"],
    [{ provider: "groq", usePaprProxy: true }, "allowed"],
    [{ provider: "anthropic", authType: "apiKey" }, "allowed"],
    [{ provider: "google", authType: "apiKey" }, "allowed"],
    [{ provider: "ollama" }, "allowed"],
    [{ provider: "anthropic", authType: "oauth" }, "check"],
    [{ provider: "openai-codex", authType: "oauth" }, "check"],
    [{ provider: "cursor" }, "blocked"],
    [{ provider: "zai", authType: "apiKey" }, "blocked"],
  ] as const)("%o → %s", (input, kind) => {
    expect(classifyGoogleDataRoute(input).kind).toBe(kind);
  });
});

describe("training checks", () => {
  it("Claude: grove off is allowed, grove on is blocked with the setting link", async () => {
    setTrainingCheckFetchForTests(fakeFetch({
      "/oauth/profile": { body: { organization: { organization_type: "claude_max" } } },
      "/oauth/account/settings": { body: { grove_enabled: false } },
    }));
    expect(await decideGoogleDataAccess({ provider: "anthropic", authType: "oauth", accessToken: "t-off" })).toEqual({ allowed: true });

    setTrainingCheckFetchForTests(fakeFetch({
      "/oauth/profile": { body: { organization: { organization_type: "claude_pro" } } },
      "/oauth/account/settings": { body: { grove_enabled: true } },
    }));
    const d = await decideGoogleDataAccess({ provider: "anthropic", authType: "oauth", accessToken: "t-on" });
    expect(d.allowed).toBe(false);
    if (!d.allowed) {
      expect(d.card.reason).toBe("training_on");
      expect(d.card.fixUrl).toBe("https://claude.ai/settings/data-privacy-controls");
      expect(d.card.text).toBe('Gmail and Drive are paused: Claude trains on your chats. Turn off "Help improve Claude" to turn them back on.');
    }
  });

  it("Claude Team skips the settings read", async () => {
    const seen: string[] = [];
    setTrainingCheckFetchForTests(fakeFetch({ "/oauth/profile": { body: { organization: { organization_type: "claude_team" } } } }, seen));
    expect(await decideGoogleDataAccess({ provider: "anthropic", authType: "oauth", accessToken: "t-team" })).toEqual({ allowed: true });
    expect(seen.some((u) => u.includes("/account/settings"))).toBe(false);
  });

  it("Claude setup-token (settings 403) asks the user to sign in", async () => {
    setTrainingCheckFetchForTests(fakeFetch({
      "/oauth/profile": { status: 403, body: {} },
      "/oauth/account/settings": { status: 403, body: {} },
    }));
    const d = await decideGoogleDataAccess({ provider: "anthropic", authType: "oauth", accessToken: "t-setup" });
    expect(d.allowed).toBe(false);
    if (!d.allowed) {
      expect(d.card.reason).toBe("cant_check");
      expect(d.card.needsSignIn).toBe(true);
    }
  });

  it("Claude setup-token falls back to the same account's Claude Code login", async () => {
    const acct: Record<string, string> = { "t-setup": "acct-1", "t-cli": "acct-1", "t-other": "acct-2" };
    setTrainingCheckFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace("Bearer ", "");
      if (String(input).includes("/profile")) {
        return new Response(JSON.stringify({ account: { uuid: acct[auth] }, organization: { organization_type: "claude_max" } }));
      }
      if (auth === "t-setup") return new Response("{}", { status: 403 });
      return new Response(JSON.stringify({ grove_enabled: false }));
    }) as typeof fetch);
    setClaudeCliTokenReaderForTests(async () => "t-cli");
    expect(await decideGoogleDataAccess({ provider: "anthropic", authType: "oauth", accessToken: "t-setup" })).toEqual({ allowed: true });

    // A Claude Code login for a different account is never used.
    clearTrainingCheckCache();
    setClaudeCliTokenReaderForTests(async () => "t-other");
    const d = await decideGoogleDataAccess({ provider: "anthropic", authType: "oauth", accessToken: "t-setup" });
    expect(d.allowed).toBe(false);
  });

  it("ChatGPT: any training flag on blocks; all off allows; business plans skip", async () => {
    setTrainingCheckFetchForTests(fakeFetch({
      "/backend-api/settings/user": { body: { settings: { training_allowed: false, codex_training_allowed: true } } },
    }));
    expect((await decideGoogleDataAccess({ provider: "openai-codex", authType: "oauth", accessToken: chatgptToken("plus") })).allowed).toBe(false);

    setTrainingCheckFetchForTests(fakeFetch({
      "/backend-api/settings/user": { body: { settings: { training_allowed: false, codex_training_allowed: false } } },
    }));
    expect((await decideGoogleDataAccess({ provider: "openai-codex", authType: "oauth", accessToken: chatgptToken("pro") })).allowed).toBe(true);

    setTrainingCheckFetchForTests(fakeFetch({}));
    expect((await decideGoogleDataAccess({ provider: "openai", authType: "oauth", accessToken: chatgptToken("business") })).allowed).toBe(true);
  });

  it("network failure blocks and is not cached", async () => {
    let calls = 0;
    setTrainingCheckFetchForTests((async () => {
      calls++;
      throw new Error("offline");
    }) as typeof fetch);
    expect((await checkTrainingCached("claude", "t-x")).state).toBe("unknown");
    const first = calls;
    expect((await checkTrainingCached("claude", "t-x")).state).toBe("unknown");
    expect(calls).toBeGreaterThan(first);
  });

  it("training off is cached 90 days per account (token rotation doesn't recheck); Recheck clears it", async () => {
    let calls = 0;
    const off = fakeFetch({
      "/oauth/profile": { body: { account: { uuid: "acct-1" }, organization: { organization_type: "claude_max" } } },
      "/oauth/account/settings": { body: { grove_enabled: false } },
    });
    // Only settings reads count; the profile lookup (account id) is per token.
    setTrainingCheckFetchForTests((async (...a: Parameters<typeof fetch>) => {
      if (String(a[0]).includes("/account/settings")) calls++;
      return off(...a);
    }) as typeof fetch);
    const t0 = 1_000_000;
    await checkTrainingCached("claude", "tok-a", {}, t0);
    const n = calls;
    expect((await checkTrainingCached("claude", "tok-b-refreshed", {}, t0 + 89 * 86_400_000)).state).toBe("off");
    expect(calls).toBe(n);
    await checkTrainingCached("claude", "tok-b", {}, t0 + 91 * 86_400_000);
    expect(calls).toBeGreaterThan(n);
    const m = calls;
    clearTrainingCheckCache();
    await checkTrainingCached("claude", "tok-b", {}, t0 + 91 * 86_400_000);
    expect(calls).toBeGreaterThan(m);
  });

  it("a different Claude account never reuses another account's cached answer", async () => {
    const profiles: Record<string, string> = { "tok-a": "acct-a", "tok-b": "acct-b" };
    setTrainingCheckFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace("Bearer ", "");
      const url = String(input);
      const body = url.includes("/profile")
        ? { account: { uuid: profiles[auth] }, organization: { organization_type: "claude_pro" } }
        : { grove_enabled: auth === "tok-b" };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch);
    expect((await checkTrainingCached("claude", "tok-a")).state).toBe("off");
    expect((await checkTrainingCached("claude", "tok-b")).state).toBe("on");
  });

  it("expired Claude Code login still uses the cached answer, even after restart and offline", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gtc-")), "c.json");
    setTrainingCheckCacheFileForTests(file);
    const acct: Record<string, string> = { "t-setup": "acct-1", "t-cli": "acct-1" };
    setTrainingCheckFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace("Bearer ", "");
      if (String(input).includes("/profile")) {
        return new Response(JSON.stringify({ account: { uuid: acct[auth] }, organization: { organization_type: "claude_max" } }));
      }
      if (auth === "t-setup") return new Response("{}", { status: 403 });
      return new Response(JSON.stringify({ grove_enabled: false }));
    }) as typeof fetch);
    setClaudeCliTokenReaderForTests(async () => ({ token: "t-cli", live: true }));
    const t0 = Date.now();
    expect((await checkTrainingCached("claude", "t-setup", {}, t0)).state).toBe("off");

    // 30 days later: app restarted, Claude Code login expired, network down.
    setTrainingCheckFetchForTests((async () => { throw new Error("offline"); }) as typeof fetch);
    setTrainingCheckCacheFileForTests(file); // reload from disk
    setClaudeCliTokenReaderForTests(async () => ({ token: "t-cli", live: false }));
    expect((await checkTrainingCached("claude", "t-setup", {}, t0 + 30 * 86_400_000)).state).toBe("off");
  });

  it("expired Claude Code login with nothing cached asks to sign in", async () => {
    setTrainingCheckFetchForTests(fakeFetch({
      "/oauth/profile": { status: 403, body: {} },
      "/oauth/account/settings": { status: 403, body: {} },
    }));
    setClaudeCliTokenReaderForTests(async () => ({ token: "t-cli-old", live: false }));
    const s = await checkTrainingCached("claude", "t-setup-2");
    expect(s.state).toBe("unknown");
    expect(s.state === "unknown" && s.needsSignIn).toBe(true);
  });

  it("the cache file never holds a token", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gtc-")), "c.json");
    setTrainingCheckCacheFileForTests(file);
    setTrainingCheckFetchForTests(fakeFetch({
      "/oauth/profile": { body: { account: { uuid: "acct-z" }, organization: { organization_type: "claude_max" } } },
      "/oauth/account/settings": { body: { grove_enabled: false } },
    }));
    await checkTrainingCached("claude", "tok-very-private-value");
    expect(fs.readFileSync(file, "utf8")).not.toContain("very-private");
  });

  it("no route context (mini-app / Python job) is allowed", async () => {
    expect(await decideGoogleDataAccess(undefined)).toEqual({ allowed: true });
  });
});

describe("google data chats", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gdc-"));
    setGoogleDataChatsFileForTests(path.join(dir, "g.json"));
  });
  afterEach(() => setGoogleDataChatsFileForTests(null));

  it("marks persist across reloads", () => {
    expect(chatHasGoogleData("c1")).toBe(false);
    markChatHasGoogleData("c1");
    setGoogleDataChatsFileForTests(path.join(dir, "g.json"));
    expect(chatHasGoogleData("c1")).toBe(true);
    expect(chatHasGoogleData("c2")).toBe(false);
  });
});
