import { describe, expect, it, vi } from "vitest";
import {
  MAX_KEY_PROBES,
  pickUsableApiKey,
  probeApiKey,
  type ApiKeyProbeResult,
} from "../../src/core/papr/apiKeyProbe.js";

const res = (status: number) => ({ status, ok: status >= 200 && status < 300 }) as Response;
const fetchOf = (r: Response | Error) =>
  vi.fn(async () => {
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;

describe("probeApiKey", () => {
  it("valid on 200, sends X-API-Key to the read-only usage endpoint", async () => {
    const f = fetchOf(res(200));
    expect(await probeApiKey("k1", { baseUrl: "https://x.test", fetchImpl: f })).toBe("valid");
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://x.test/v1/credits/usage");
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>)["X-API-Key"]).toBe("k1");
  });

  it("rejected on 401 (key has no developer user)", async () => {
    expect(await probeApiKey("k", { baseUrl: "https://x.test", fetchImpl: fetchOf(res(401)) })).toBe("rejected");
  });

  it.each([403, 404, 429, 500, 503])("unknown on %i", async (status) => {
    expect(await probeApiKey("k", { baseUrl: "https://x.test", fetchImpl: fetchOf(res(status)) })).toBe("unknown");
  });

  it("unknown when the network fails", async () => {
    expect(await probeApiKey("k", { baseUrl: "https://x.test", fetchImpl: fetchOf(new Error("offline")) })).toBe("unknown");
  });
});

describe("pickUsableApiKey", () => {
  const probeMap = (m: Record<string, ApiKeyProbeResult>) => async (k: string) => m[k] ?? "unknown";

  it("returns the first valid key, skipping a rejected first key", async () => {
    expect(await pickUsableApiKey(["bad", "good"], probeMap({ bad: "rejected", good: "valid" }))).toBe("good");
  });

  it("returns null when every key is rejected (caller creates a new key)", async () => {
    expect(await pickUsableApiKey(["a", "b"], probeMap({ a: "rejected", b: "rejected" }))).toBeNull();
  });

  it("keeps an inconclusive key instead of creating a new one when offline", async () => {
    expect(await pickUsableApiKey(["a", "b"], probeMap({ a: "unknown", b: "unknown" }))).toBe("a");
  });

  it("prefers a later valid key over an earlier inconclusive one", async () => {
    expect(await pickUsableApiKey(["a", "b"], probeMap({ a: "unknown", b: "valid" }))).toBe("b");
  });

  it("returns null for no keys", async () => {
    expect(await pickUsableApiKey([])).toBeNull();
  });

  it("does not claim all rejected when keys exist beyond the probe cap", async () => {
    const keys = Array.from({ length: MAX_KEY_PROBES + 2 }, (_, i) => `k${i}`);
    const all = Object.fromEntries(keys.map((k) => [k, "rejected" as const]));
    expect(await pickUsableApiKey(keys, probeMap(all))).toBe(`k${MAX_KEY_PROBES}`);
  });
});
