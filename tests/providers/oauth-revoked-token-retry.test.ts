import { describe, expect, it } from "vitest";
import {
  adoptRefreshedToken,
  isOAuthTokenRejection,
} from "../../src/gateway/services/providers/oauthRevokedRetry";

describe("isOAuthTokenRejection", () => {
  it("matches the revoked-token body Anthropic returns", () => {
    expect(
      isOAuthTokenRejection(
        '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}',
      ),
    ).toBe(true);
    expect(isOAuthTokenRejection({ statusCode: 401 })).toBe(true);
  });
  it("ignores rate limits and spent allowance", () => {
    expect(isOAuthTokenRejection({ statusCode: 429 })).toBe(false);
    expect(isOAuthTokenRejection("401 usage limit reached")).toBe(false);
  });
});

describe("adoptRefreshedToken", () => {
  it("installs a newer token on the live options", async () => {
    const opts = { apiKey: "old" };
    expect(await adoptRefreshedToken(opts, async () => "new")).toBe(true);
    expect(opts.apiKey).toBe("new");
  });
  it("does not loop when the store holds the same token or nothing", async () => {
    const opts = { apiKey: "same" };
    expect(await adoptRefreshedToken(opts, async () => "same")).toBe(false);
    expect(await adoptRefreshedToken(opts, async () => null)).toBe(false);
    expect(await adoptRefreshedToken(opts, undefined)).toBe(false);
    expect(await adoptRefreshedToken(opts, async () => { throw new Error("x"); })).toBe(false);
  });
});

import { streamWithTokenRetry } from "../../src/gateway/services/providers/oauthRevokedRetry";

const revoked = {
  type: "error",
  error: '401 {"error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}',
};

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("streamWithTokenRetry", () => {
  it("re-opens once with the current token after a revoked first answer", async () => {
    const seen: string[] = [];
    const open = async function* (o: Record<string, unknown>) {
      seen.push(String(o.apiKey));
      if (o.apiKey === "old") yield revoked;
      else yield { type: "text_delta" };
    };
    const events = await collect(streamWithTokenRetry(open, { apiKey: "old" }, async () => "new"));
    expect(seen).toEqual(["old", "new"]);
    expect(events).toEqual([{ type: "text_delta" }]);
  });
  it("surfaces the rejection when no newer token exists", async () => {
    const open = async function* () { yield revoked; };
    const events = await collect(streamWithTokenRetry(open, { apiKey: "old" }, async () => "old"));
    expect(events).toEqual([revoked]);
  });
  it("retries a thrown rejection and rethrows if unrecoverable", async () => {
    const open = async function* (): AsyncGenerator<{ type: string }> {
      throw new Error("401 OAuth access token has been revoked");
    };
    await expect(collect(streamWithTokenRetry(open, { apiKey: "a" }))).rejects.toThrow(/revoked/);
  });
  it("does not retry once output has started, or on unrelated errors", async () => {
    let calls = 0;
    const open = async function* () {
      calls++;
      yield { type: "text_delta" };
      yield revoked;
    };
    const events = await collect(streamWithTokenRetry(open, { apiKey: "a" }, async () => "b"));
    expect(calls).toBe(1);
    expect(events).toHaveLength(2);
    const rate = async function* () { yield { type: "error", error: "429 rate limit" }; };
    expect(await collect(streamWithTokenRetry(rate, { apiKey: "a" }, async () => "b"))).toHaveLength(1);
  });
});

import { resolveReplacementToken } from "../../src/gateway/services/providers/oauthRevokedRetry";

describe("resolveReplacementToken (#1493)", () => {
  it("uses the stored token when a background refresh already landed — no renewal", async () => {
    let renewed = 0;
    const token = await resolveReplacementToken({
      rejected: "old",
      reread: async () => "new",
      renew: async () => { renewed++; return "other"; },
    });
    expect(token).toBe("new");
    expect(renewed).toBe(0);
  });
  it("asks for a renewal when the store still holds the refused token", async () => {
    // The case from the report: revoked by a renewal elsewhere (Claude Code),
    // so re-reading hands back the same dead token.
    const asked: Array<string | undefined> = [];
    const token = await resolveReplacementToken({
      rejected: "old",
      reread: async () => "old",
      renew: async (refused) => { asked.push(refused); return "renewed"; },
    });
    expect(token).toBe("renewed");
    expect(asked).toEqual(["old"]);
  });
  it("reports null for a dead login instead of the refused token", async () => {
    expect(await resolveReplacementToken({ rejected: "old", reread: async () => "old", renew: async () => null })).toBeNull();
    expect(await resolveReplacementToken({ rejected: "old", reread: async () => null, renew: async () => "old" })).toBeNull();
    expect(
      await resolveReplacementToken({
        rejected: "old",
        reread: async () => { throw new Error("ipc"); },
        renew: async () => { throw new Error("ipc"); },
      }),
    ).toBeNull();
  });
});

describe("adoptRefreshedToken passes the refused token", () => {
  it("so the resolver can tell a stale re-read from a real replacement", async () => {
    const seen: Array<string | undefined> = [];
    const opts = { apiKey: "old" };
    await adoptRefreshedToken(opts, async (rejected) => { seen.push(rejected); return "new"; });
    expect(seen).toEqual(["old"]);
  });
});

describe("streamWithTokenRetry reports the adopted token", () => {
  it("so a later attempt built from older options does not start on the refused one", async () => {
    const adopted: string[] = [];
    const open = async function* (o: Record<string, unknown>) {
      if (o.apiKey === "old") yield revoked;
      else yield { type: "text_delta" };
    };
    await collect(streamWithTokenRetry(open, { apiKey: "old" }, async () => "new", (t) => adopted.push(t)));
    expect(adopted).toEqual(["new"]);
    const none: string[] = [];
    await collect(streamWithTokenRetry(async function* () { yield revoked; }, { apiKey: "old" }, async () => null, (t) => none.push(t)));
    expect(none).toEqual([]);
  });
});

// Erik (Dec 20, 7:44–7:47 PM): three ChatGPT sends failed with sign-in errors
// right after upgrading. They were not seen as token rejections, so the turn
// never asked main to renew the token and he had to reconnect by hand.
describe("ChatGPT sign-in expiry", () => {
  it("counts as a token rejection so the turn renews and retries", () => {
    expect(isOAuthTokenRejection(new Error("Provided authentication token is expired. Please try signing in again."))).toBe(true);
    expect(isOAuthTokenRejection(new Error("Your authentication token has been invalidated. Please try signing in again."))).toBe(true);
  });
  it("still leaves a ChatGPT usage limit alone", () => {
    expect(isOAuthTokenRejection(new Error("You have hit your ChatGPT usage limit (plus plan). Try again in ~212 min."))).toBe(false);
  });
});
