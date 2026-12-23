import { beforeEach, describe, expect, it, vi } from "vitest";

const keys: Record<string, string | undefined> = {};
let proxy: { apiKey: string; usePaprProxy: true } | null = null;
let decision: "credits" | "ask" | "no" = "ask";
const askInChat = vi.fn();
const jobRetry = vi.fn();

vi.mock("../../utils/keyResolver.js", () => ({
  getApiKeys: async (names: string[]) => Object.fromEntries(names.map((n) => [n, keys[n]])),
  resolvePaprProxyAuth: async () => proxy,
}));
vi.mock("../notifications/proxyConsent.js", () => ({
  chatCreditsDecision: async () => decision,
  askInChat: (...a: unknown[]) => askInChat(...a),
}));
vi.mock("../../utils/resolveJobSessionAuth.js", () => ({
  resolveOAuthRateLimitRetryCredentials: (...a: unknown[]) => jobRetry(...a),
}));

const { chatCreditsFallback, resetFromQuotaText } = await import("./chatCreditsFallback.js");
const limitText =
  "Your subscription's usage limit is reached — retrying won't help until it resets. Access returns Dec 22, 2026, 7:40 PM UTC.\n\nSwitch…";

describe("chatCreditsFallback", () => {
  beforeEach(() => {
    for (const k of Object.keys(keys)) delete keys[k];
    proxy = { apiKey: "papr-key", usePaprProxy: true };
    decision = "ask";
    askInChat.mockReset();
    jobRetry.mockReset();
  });

  it("reads the reset instant from the gateway's quota sentence", () => {
    expect(resetFromQuotaText(limitText)).toBe("2026-12-22T19:40:00.000Z");
    expect(resetFromQuotaText("no reset here")).toBeUndefined();
  });

  it("your own API key first, no question", async () => {
    keys.OPENAI_API_KEY = "sk-own";
    const r = await chatCreditsFallback({ chatId: "c1", provider: "openai-codex", why: "limit", errorText: limitText });
    expect(r).toMatchObject({ kind: "retry", apiKey: "sk-own", usePaprProxy: false });
    expect(askInChat).not.toHaveBeenCalled();
  });

  it("no yes yet: spends nothing and asks in the chat, carrying the reset", async () => {
    const r = await chatCreditsFallback({ chatId: "c1", provider: "openai-codex", why: "limit", errorText: limitText });
    expect(r).toEqual({ kind: "ask", resetsAt: "2026-12-22T19:40:00.000Z" });
    expect(askInChat).toHaveBeenCalledWith("c1", "ChatGPT hit its limit.");
  });

  it("after a yes: retries on Papr credits", async () => {
    decision = "credits";
    const r = await chatCreditsFallback({ chatId: "c1", provider: "anthropic", why: "limit", errorText: limitText });
    expect(r).toMatchObject({ kind: "retry", apiKey: "papr-key", usePaprProxy: true });
  });

  it("credits off, or not signed in to Papr: the limit stands", async () => {
    decision = "no";
    expect(await chatCreditsFallback({ chatId: "c1", provider: "openai", why: "limit", errorText: "" })).toBeNull();
    decision = "ask";
    proxy = null;
    expect(await chatCreditsFallback({ chatId: "c1", provider: "openai", why: "limit", errorText: "" })).toBeNull();
    expect(askInChat).not.toHaveBeenCalled();
  });

  it("job runs never ask: a refused model keeps the job rule, limits are the job runner's", async () => {
    jobRetry.mockResolvedValue({ apiKey: "papr-key", authType: "apiKey", usePaprProxy: true });
    const r = await chatCreditsFallback({ chatId: "job:1:2", provider: "openai", why: "plan", errorText: "" });
    expect(r).toMatchObject({ kind: "retry", usePaprProxy: true });
    expect(await chatCreditsFallback({ chatId: "job:1:2", provider: "openai", why: "limit", errorText: "" })).toBeNull();
    expect(askInChat).not.toHaveBeenCalled();
  });

  it("other providers are untouched", async () => {
    expect(await chatCreditsFallback({ chatId: "c1", provider: "google", why: "limit", errorText: "" })).toBeNull();
  });
});
