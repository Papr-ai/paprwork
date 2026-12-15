/**
 * Ends one Parse session on the server (sign-out).
 *
 * Signing out used to only forget the token locally, so a copied token kept
 * working for its full year. Calling Parse /logout deletes that one session;
 * the person's other devices keep their own sessions.
 *
 * Best effort: never throws, capped at 3s, so sign-out always completes.
 */

const DEFAULT_PARSE_URL = "https://server.papr.ai/parse";
const DEFAULT_APP_ID = "671e705a-f735-4ec0-8474-15899a475440";

export function parseRestUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PARSE_SERVER_URL) return env.PARSE_SERVER_URL.replace(/\/$/, "");
  if (env.PARSE_GRAPHQL_URL) return env.PARSE_GRAPHQL_URL.replace(/\/graphql\/?$/, "/parse");
  return DEFAULT_PARSE_URL;
}

export async function endParseSession(
  sessionToken: string | null | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const token = sessionToken?.trim();
  if (!token) return false;
  try {
    const res = await fetchImpl(`${parseRestUrl()}/logout`, {
      method: "POST",
      headers: {
        "X-Parse-Application-Id": process.env.PARSE_APP_ID || DEFAULT_APP_ID,
        "X-Parse-Session-Token": token,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch (err) {
    console.warn("[endParseSession] could not end session:", err instanceof Error ? err.message : err);
    return false;
  }
}
