/**
 * memory calls made with the caller's Papr session: on 401, get a fresh session once and retry.
 *
 * A 401 here almost never means the person's sign-in expired. Claude's token was just verified;
 * the Papr session behind it was replaced (workspace switch, renewal) or revoked while this host
 * or a memory instance still had it cached (2026-12-19). Only a second 401 is reported.
 */
import type { McpCaller } from "./auth.js";

export const SESSION_LOST = "Papr couldn't confirm your sign-in. Try again in a moment; if it keeps happening, reconnect Papr.";

export async function withSessionRetry(
  caller: McpCaller,
  send: (sessionToken: string) => Promise<Response>,
): Promise<Response> {
  const res = await send(caller.sessionToken);
  if (res.status !== 401 || !caller.refresh) return res;
  let fresh: McpCaller;
  try {
    fresh = await caller.refresh();
  } catch {
    return res;
  }
  // Later calls in this request use the new session too.
  caller.sessionToken = fresh.sessionToken;
  return send(fresh.sessionToken);
}
