/**
 * The visitor's Papr session ended (signed out elsewhere, revoked, expired) but the
 * browser still sends its cookie. Memory answers 401, which used to surface as a bare
 * "Resolve app failed (401)" page or a misleading "no access" message.
 *
 * Confirm with Parse that the session is really dead (so a 401 for any other reason
 * can't loop through sign-in), clear the cookie, and send the person to sign in again.
 */
import type { Request, Response } from "express";
import { CloudSessionRejectedError } from "./cloudAppPublishClient.js";
import {
  clearLegacySessionCookies,
  readCloudAppSessionFromCookie,
  resolveCloudAuthReturnToFromRequest,
} from "./cloudAppHostCookies.js";
import { validateParseSessionToken } from "./validateParseSessionToken.js";

export const SESSION_ENDED_MESSAGE = "Your Papr session ended. Sign in again to continue.";

function requestIsSecure(req: Request): boolean {
  return req.protocol === "https" || req.headers["x-forwarded-proto"] === "https";
}

export async function respondIfSessionEnded(
  req: Request,
  res: Response,
  err: unknown,
  options: { html?: boolean } = {},
  validate: typeof validateParseSessionToken = validateParseSessionToken,
): Promise<boolean> {
  if (!(err instanceof CloudSessionRejectedError)) return false;
  return respondIfCookieSessionDead(req, res, options, validate);
}

/**
 * Same as respondIfSessionEnded, for paths that never throw: memory answers a dead
 * session with "no access" (canRead false). Call only on a denial, so live traffic
 * pays nothing extra.
 */
export async function respondIfCookieSessionDead(
  req: Request,
  res: Response,
  options: { html?: boolean } = {},
  validate: typeof validateParseSessionToken = validateParseSessionToken,
): Promise<boolean> {
  if (res.headersSent) return false;
  const token = readCloudAppSessionFromCookie(req.headers.cookie)?.sessionToken;
  // Only the browser cookie can be cleared here; a live session means the 401 was something else.
  if (!token || (await validate(token))) return false;

  for (const cookie of clearLegacySessionCookies(requestIsSecure(req))) {
    res.append("Set-Cookie", cookie);
  }
  const returnTo = resolveCloudAuthReturnToFromRequest(req);
  const loginUrl = `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
  if (options.html) {
    res.redirect(302, loginUrl);
  } else {
    res.status(401).json({
      error: "session_ended",
      authenticated: false,
      loginUrl,
      message: SESSION_ENDED_MESSAGE,
    });
  }
  return true;
}
