/**
 * Papr web login for Cloud App Host (Auth0 PKCE + HttpOnly session cookies).
 */

import express, { type Express, type Request, type Response } from "express";
import {
  buildAuth0AuthorizeUrl,
  decodeIdToken,
  exchangeCodeForTokens,
  extractParseSessionFromIdToken,
  formatAuth0CallbackError,
  generateAuthState,
  generateCodeChallenge,
  generateCodeVerifier,
  getCloudAppHostAuth0Config,
  parseSignInIdentifier,
  type PaprAuthMode,
} from "../../../core/utils/paprAuth0Pkce.js";
import { allowSmsSignInAttempt } from "./smsSignInLimiter.js";
import {
  appLabelFromReturnTo,
  buildPaprAuthCallbackPageHtml,
  humanizeAppSlug,
} from "../../../resources/mini-app-sdk/papr-auth-ui.js";
import { parseCookieHeader, headerSessionToken } from "./cloudAppHostContext.js";
import { endParseSession } from "./endParseSession.js";
import { getVerifiedCaller, verifiedCallerMiddleware } from "./verifiedCallerIdentity.js";
import {
  buildAuthPendingCookie,
  buildSessionCookie,
  clearAuthPendingCookie,
  clearLegacySessionCookies,
  getSessionCookieDiagnostics,
  isBrowsableCloudReturnToPath,
  readAuthPendingCookie,
  readCloudAppSessionFromCookie,
  resolveCloudAuthReturnToPath,
} from "./cloudAppHostCookies.js";
import { handleCloudAppHostDesktopBridge } from "./cloudAppHostDesktopBridge.js";

function requestIsSecure(req: Request): boolean {
  return req.protocol === "https" || req.headers["x-forwarded-proto"] === "https";
}

function publicBaseUrl(req: Request): string {
  const configured = process.env.PAPR_CLOUD_APP_PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/$/, "");
  const host = req.get("host") ?? "localhost:8787";
  return `${requestIsSecure(req) ? "https" : "http"}://${host}`;
}

function resolveReturnToFromRequest(req: Request, candidate?: string): string {
  const cookies = parseCookieHeader(req.headers.cookie);
  return resolveCloudAuthReturnToPath(candidate, {
    namespaceId: cookies.papr_cloud_ns,
    slug: cookies.papr_cloud_slug,
  });
}

export class CloudAppHostAuthService {
  registerRoutes(app: Express): void {
    // Must be first: every route below reads caller identity.
    app.use(verifiedCallerMiddleware());
    app.get("/auth/login", (req, res) => this.handleLogin(req, res));
    // Gate one-box: phone or email, posted (keeps it out of URLs and logs).
    app.post(
      "/auth/login",
      express.urlencoded({ extended: false, limit: "2kb" }),
      (req, res) => this.handleIdentifierLogin(req, res),
    );
    app.get("/auth/callback", (req, res) => void this.handleCallback(req, res));
    app.get("/auth/logout", (req, res) => void this.handleLogout(req, res));
    app.get("/auth/status", (req, res) => this.handleStatus(req, res));
    app.get("/auth/desktop-bridge", (req, res) =>
      void handleCloudAppHostDesktopBridge(req, res).catch((err: unknown) => {
        console.error("[CloudAppHost] desktop-bridge error:", err);
        if (!res.headersSent) {
          res.status(500).json({ error: "desktop_bridge_failed" });
        }
      }),
    );
  }

  /**
   * Session token for memory calls. Prefers the verified caller (cookie or a
   * Parse-validated header); falls back to the raw header only before the
   * verification middleware ran — memory validates the token itself anyway.
   */
  getSessionToken(req: Request): string | undefined {
    const verified = getVerifiedCaller(req);
    if (verified) return verified.sessionToken;
    return (
      readCloudAppSessionFromCookie(req.headers.cookie)?.sessionToken ??
      headerSessionToken(req.headers)
    );
  }

  /**
   * Caller user id — ONLY from a verified source. The x-papr-external-user-id
   * header is never trusted on its own (it decides per-user DB routing,
   * owner checks and row ACLs).
   */
  getExternalUserId(req: Request): string | undefined {
    const verified = getVerifiedCaller(req);
    if (verified) return verified.userId;
    return readCloudAppSessionFromCookie(req.headers.cookie)?.externalUserId;
  }

  /** Unverified acting-user id from an API-key caller — forward to memory only. */
  getApiKeyUserClaim(req: Request): string | undefined {
    return getVerifiedCaller(req)?.apiKeyClaim;
  }

  getSessionEmail(req: Request): string | undefined {
    const verified = getVerifiedCaller(req);
    if (verified) return verified.email;
    return readCloudAppSessionFromCookie(req.headers.cookie)?.email;
  }

  private handleStatus(req: Request, res: Response): void {
    const sessionToken = this.getSessionToken(req);
    const diagnostics = getSessionCookieDiagnostics(req.headers.cookie);
    const body: Record<string, unknown> = {
      loggedIn: Boolean(sessionToken),
      ...diagnostics,
    };
    if (
      diagnostics.sessionCookiePresent &&
      !diagnostics.sessionCookieValid &&
      !sessionToken
    ) {
      body.hint =
        "A session cookie was sent but could not be verified. Try signing out and in again. " +
        "If it keeps happening, the server signing key may have rotated.";
    }
    res.json(body);
  }

  /** POST /auth/login — the gate's "phone number or email" box. */
  private handleIdentifierLogin(req: Request, res: Response): void {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawReturnTo = typeof body.returnTo === "string" ? body.returnTo : "/";
    const id = parseSignInIdentifier(body.identifier);
    if (!id) {
      const returnTo = resolveReturnToFromRequest(req, rawReturnTo);
      res.redirect(303, `/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
      return;
    }
    if (id.kind === "phone" && !allowSmsSignInAttempt(req.ip ?? "unknown", id.value)) {
      res
        .status(429)
        .type("text/plain")
        .send("Too many sign-in codes requested. Please wait a few minutes and try again.");
      return;
    }
    this.handleLogin(req, res, {
      returnTo: rawReturnTo,
      mode: id.kind === "phone" ? "phone" : "login",
      loginHint: id.value,
    });
  }

  private handleLogin(
    req: Request,
    res: Response,
    override?: { returnTo: string; mode: PaprAuthMode; loginHint: string },
  ): void {
    const secure = requestIsSecure(req);
    const returnTo = resolveReturnToFromRequest(
      req,
      override?.returnTo ?? (typeof req.query.returnTo === "string" ? req.query.returnTo : "/"),
    );
    const mode: PaprAuthMode =
      override?.mode ??
      (req.query.mode === "signup" || req.query.mode === "phone" ? req.query.mode : "login");
    const existingSession = this.getSessionToken(req);

    // Already signed in — skip Auth0 (prevents sign-in loop when access is still denied).
    if (existingSession) {
      res.redirect(302, returnTo);
      return;
    }

    const error =
      !override && typeof req.query.error === "string" ? req.query.error : undefined;
    // After a failed callback, send users back to the app gate (app name + Sign in button).
    if (error && isBrowsableCloudReturnToPath(returnTo)) {
      res.redirect(302, returnTo);
      return;
    }

    const config = getCloudAppHostAuth0Config(publicBaseUrl(req));
    const state = generateAuthState();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = generateCodeChallenge(codeVerifier);

    res.append(
      "Set-Cookie",
      buildAuthPendingCookie({ state, codeVerifier, returnTo }, secure),
    );

    const authUrl = buildAuth0AuthorizeUrl(config, {
      state,
      codeChallenge,
      mode,
      loginHint: override?.loginHint,
    });
    res.redirect(override ? 303 : 302, authUrl.toString());
  }

  private loginErrorPath(returnTo: string, message: string): string {
    return `/auth/login?returnTo=${encodeURIComponent(returnTo)}&error=${encodeURIComponent(message)}`;
  }

  private async handleCallback(req: Request, res: Response): Promise<void> {
    const secure = requestIsSecure(req);
    const error = typeof req.query.error === "string" ? req.query.error : undefined;
    if (error) {
      const message = formatAuth0CallbackError(
        error,
        typeof req.query.error_description === "string"
          ? req.query.error_description
          : null,
      );
      const returnTo = resolveReturnToFromRequest(req);
      res.redirect(302, this.loginErrorPath(returnTo, message));
      return;
    }

    const code = typeof req.query.code === "string" ? req.query.code : null;
    const state = typeof req.query.state === "string" ? req.query.state : null;
    const pending = readAuthPendingCookie(req.headers.cookie);

    const existingSession = this.getSessionToken(req);
    const fallbackReturnTo = resolveReturnToFromRequest(req, pending?.returnTo);

    if (!code || !state) {
      res.redirect(
        302,
        this.loginErrorPath(
          fallbackReturnTo,
          "Login session expired. Please try again.",
        ),
      );
      return;
    }

    if (!pending || pending.state !== state) {
      // Callback hit twice, pending expired, or signing key mismatch — don't strand users
      // who already have a valid session from a prior successful login.
      if (existingSession) {
        res.redirect(302, fallbackReturnTo);
        return;
      }
      res.redirect(
        302,
        this.loginErrorPath(
          fallbackReturnTo,
          "Login session expired. Please try again.",
        ),
      );
      return;
    }

    try {
      const config = getCloudAppHostAuth0Config(publicBaseUrl(req));
      const tokens = await exchangeCodeForTokens(config, code, pending.codeVerifier);
      if (!tokens.id_token) {
        throw new Error("No ID token received from Auth0");
      }

      const claims = extractParseSessionFromIdToken(decodeIdToken(tokens.id_token));
      const returnTo = resolveReturnToFromRequest(req, pending.returnTo);

      for (const clearCookie of clearLegacySessionCookies(secure)) {
        res.append("Set-Cookie", clearCookie);
      }
      res.append("Set-Cookie", buildSessionCookie(claims.sessionToken, secure, claims.objectId, claims.email));
      res.append("Set-Cookie", clearAuthPendingCookie(secure));
      // 200 + client redirect: browsers reliably persist Set-Cookie vs 302 OAuth chains.
      const cookies = parseCookieHeader(req.headers.cookie);
      const appLabel = cookies.papr_cloud_slug
        ? humanizeAppSlug(cookies.papr_cloud_slug)
        : appLabelFromReturnTo(returnTo);
      res.status(200).setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(buildPaprAuthCallbackPageHtml({ returnTo, appLabel }));
    } catch (err) {
      const message = err instanceof Error ? err.message : "Login failed";
      res.append("Set-Cookie", clearAuthPendingCookie(secure));
      const returnTo = resolveReturnToFromRequest(req, pending.returnTo);
      res.redirect(302, this.loginErrorPath(returnTo, message));
    }
  }

  private async handleLogout(req: Request, res: Response): Promise<void> {
    const secure = requestIsSecure(req);
    // End the session on the server when a web sign-in here created it. A
    // desktop-bridge cookie shares the desktop's session: leave that one alone.
    const session = readCloudAppSessionFromCookie(req.headers.cookie);
    if (session?.webLogin) await endParseSession(session.sessionToken);
    const returnTo = resolveReturnToFromRequest(
      req,
      typeof req.query.returnTo === "string" ? req.query.returnTo : "/",
    );
    for (const clearCookie of clearLegacySessionCookies(secure)) {
      res.append("Set-Cookie", clearCookie);
    }
    res.redirect(302, returnTo);
  }
}
