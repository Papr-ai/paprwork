/**
 * Probe whether the memory server accepts an API key.
 *
 * Sign-in reuses the first active namespace key. A key whose record has no
 * developer user is rejected by the server with 401 ("could not extract
 * developer user ID"), so reusing it leaves every cloud call failing.
 *
 * "unknown" (network error, 5xx, timeout) must never be treated as rejected,
 * otherwise being offline would mint a new key on every sign-in.
 */
export type ApiKeyProbeResult = "valid" | "rejected" | "unknown";

const PROBE_TIMEOUT_MS = 8_000;
/** Cap probes so a namespace with many stale keys cannot slow sign-in. */
export const MAX_KEY_PROBES = 5;

export function resolveProbeBaseUrl(): string {
  const override = process.env.PAPR_MEMORY_SERVER_URL?.trim();
  return (override || "https://memory.papr.ai").replace(/\/$/, "");
}

export async function probeApiKey(
  apiKey: string,
  opts: { baseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<ApiKeyProbeResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl ?? resolveProbeBaseUrl();
  try {
    // Read-only, authenticated with X-API-Key only (no writes, no side effects).
    const res = await doFetch(`${base}/v1/credits/usage`, {
      method: "GET",
      headers: { "X-API-Key": apiKey },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.status === 401) return "rejected";
    if (res.ok) return "valid";
    // 403/404/429/5xx say nothing about the key itself.
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * First key the server accepts. Returns null only when every probed key was
 * rejected, which is the one case where a new key should be created. If any
 * probe was inconclusive, fall back to the first unprobed-or-unknown key.
 */
export async function pickUsableApiKey(
  keys: string[],
  probe: (key: string) => Promise<ApiKeyProbeResult> = probeApiKey,
): Promise<string | null> {
  if (keys.length === 0) return null;
  let sawUnknown: string | null = null;
  for (const key of keys.slice(0, MAX_KEY_PROBES)) {
    const result = await probe(key);
    if (result === "valid") return key;
    if (result === "unknown" && !sawUnknown) sawUnknown = key;
  }
  if (sawUnknown) return sawUnknown;
  // Keys beyond the probe cap were never checked, so don't claim all rejected.
  return keys.length > MAX_KEY_PROBES ? keys[MAX_KEY_PROBES] : null;
}
