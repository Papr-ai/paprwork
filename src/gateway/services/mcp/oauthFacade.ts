/**
 * OAuth facade: lets any AI agent (Claude, ChatGPT, others) connect by URL alone without Auth0
 * creating a client per user.
 *
 * An agent's automatic registration (RFC 7591 dynamic client registration) would create one
 * Auth0 application per connecting user. Auth0 caps applications per tenant, so that fails at
 * scale (and already fails: the tenant is at its cap). Instead this server is the
 * authorization server the agent discovers, and:
 *   - /oauth/register always answers with the ONE shared Auth0 client ("Papr MCP connector").
 *     Nothing is created. The agent is told it is a public client (no secret).
 *   - authorization goes straight to Auth0's /authorize (Auth0 shows the Papr sign-in and
 *     enforces the client's callback allow-list).
 *   - /oauth/token proxies to Auth0's /oauth/token and adds the client secret server-side, so
 *     the secret never reaches the agent. PKCE still binds every code to the client that asked.
 * Access tokens are still Auth0 tokens for the MCP audience, verified exactly as before.
 *
 * Off unless PAPR_MCP_OAUTH_CLIENT_ID is set; then the protected-resource metadata points at
 * this server instead of Auth0.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Express, Request, Response } from "express";
import type { McpEndpointConfig } from "./config.js";

export interface OAuthFacadeConfig {
  clientId: string;
  clientSecret?: string;
  /** Redirect URIs the shared client allows (mirrors its Auth0 callbacks). */
  redirectUris: string[];
  /**
   * Redirect URI prefixes also allowed. ChatGPT uses a per-connector callback
   * (https://chatgpt.com/connector/oauth/{callback_id}) unless the server supports
   * RFC 9207 issuer identification, so an exact list can't cover it.
   */
  redirectPrefixes?: string[];
}

const DEFAULT_REDIRECT_PREFIXES = ["https://chatgpt.com/connector/oauth/"];

export function isAllowedRedirect(facade: OAuthFacadeConfig, uri: string): boolean {
  if (facade.redirectUris.includes(uri)) return true;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.search || parsed.hash) return false;
  return (facade.redirectPrefixes ?? []).some((prefix) => {
    if (!uri.startsWith(prefix)) return false;
    const rest = uri.slice(prefix.length);
    return /^[A-Za-z0-9_-]{1,128}$/.test(rest);
  });
}

/** Callback URLs of the agents we support out of the box. Add more with PAPR_MCP_OAUTH_REDIRECT_URIS. */
const DEFAULT_REDIRECTS = [
  "https://claude.ai/api/mcp/auth_callback", // Claude
  "https://claude.com/api/mcp/auth_callback", // Claude
  "https://chatgpt.com/connector_platform_oauth_redirect", // ChatGPT
];
const SCOPES = ["openid", "profile", "email", "offline_access"];

export function loadOAuthFacadeConfig(): OAuthFacadeConfig | undefined {
  const clientId = process.env.PAPR_MCP_OAUTH_CLIENT_ID?.trim();
  if (!clientId) return undefined;
  const extra = (process.env.PAPR_MCP_OAUTH_REDIRECT_URIS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const prefixes = (process.env.PAPR_MCP_OAUTH_REDIRECT_PREFIXES || "").split(",").map((s) => s.trim()).filter(Boolean);
  return {
    clientId,
    clientSecret: process.env.PAPR_MCP_OAUTH_CLIENT_SECRET?.trim() || undefined,
    redirectUris: [...DEFAULT_REDIRECTS, ...extra],
    redirectPrefixes: [...DEFAULT_REDIRECT_PREFIXES, ...prefixes],
  };
}

/** Issuer of the facade: the MCP resource's origin (no path, so RFC 8414 well-known is at the root). */
export function facadeIssuer(cfg: McpEndpointConfig): string {
  return new URL(cfg.resourceUrl).origin;
}

export function authorizationServerMetadata(cfg: McpEndpointConfig): Record<string, unknown> {
  const issuer = facadeIssuer(cfg);
  return {
    issuer,
    // Our own authorize/callback pair fronts Auth0 so every response carries `iss` (RFC 9207).
    // ChatGPT then uses its one stable redirect instead of a per-connector callback.
    authorization_endpoint: `${issuer}/oauth/authorize`,
    authorization_response_iss_parameter_supported: true,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    jwks_uri: `${cfg.issuer}.well-known/jwks.json`,
    scopes_supported: SCOPES,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  };
}

const STATE_TTL_MS = 15 * 60_000;

function stateKey(facade: OAuthFacadeConfig): string {
  return process.env.PAPR_MCP_OAUTH_STATE_SECRET?.trim() || facade.clientSecret || facade.clientId;
}

/** Signed, expiring envelope carrying the client's redirect_uri and state through Auth0. */
export function sealState(facade: OAuthFacadeConfig, data: { r: string; s?: string }, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ ...data, e: now + STATE_TTL_MS })).toString("base64url");
  const mac = createHmac("sha256", stateKey(facade)).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function openState(facade: OAuthFacadeConfig, sealed: string, now = Date.now()): { r: string; s?: string } | undefined {
  const [body, mac] = sealed.split(".");
  if (!body || !mac) return undefined;
  const want = Buffer.from(createHmac("sha256", stateKey(facade)).update(body).digest("base64url"));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return undefined;
  try {
    const d = JSON.parse(Buffer.from(body, "base64url").toString()) as { r?: unknown; s?: unknown; e?: unknown };
    if (typeof d.r !== "string" || typeof d.e !== "number" || d.e < now) return undefined;
    if (!isAllowedRedirect(facade, d.r)) return undefined;
    return { r: d.r, s: typeof d.s === "string" ? d.s : undefined };
  } catch {
    return undefined;
  }
}

function oauthError(res: Response, status: number, error: string, description: string): void {
  res.status(status).json({ error, error_description: description });
}

export function registerOAuthFacade(app: Express, cfg: McpEndpointConfig, facade: OAuthFacadeConfig, fetchImpl: typeof fetch = fetch): void {
  const meta = authorizationServerMetadata(cfg);
  const sendMeta = (_req: Request, res: Response): void => {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(meta);
  };
  app.get("/.well-known/oauth-authorization-server", sendMeta);
  app.get("/.well-known/openid-configuration", sendMeta);

  // RFC 7591: hand back the shared client. Never creates anything.
  app.post("/oauth/register", (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { redirect_uris?: unknown; client_name?: unknown };
    const asked = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!asked.length) return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris is required");
    const bad = asked.filter((u) => !isAllowedRedirect(facade, u));
    if (bad.length) {
      // Logged so a new client's callback can be diagnosed without guessing.
      console.warn(`[McpOAuth] register rejected redirect_uris=${JSON.stringify(bad).slice(0, 500)} client=${String(body.client_name ?? "").slice(0, 60)}`);
      return oauthError(res, 400, "invalid_redirect_uri", `Redirect URI not allowed: ${bad.join(", ")}`);
    }
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({
      client_id: facade.clientId,
      client_id_issued_at: 0,
      client_name: typeof body.client_name === "string" ? body.client_name : "AI agent",
      redirect_uris: asked,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  const callbackUrl = `${facadeIssuer(cfg)}/oauth/mcp/callback`;

  // Front door for sign-in: check client + redirect, then hand off to Auth0 with OUR callback.
  app.get("/oauth/authorize", (req: Request, res: Response) => {
    const q = req.query as Record<string, unknown>;
    const redirectUri = typeof q.redirect_uri === "string" ? q.redirect_uri : "";
    if (String(q.client_id ?? "") !== facade.clientId) return oauthError(res, 400, "invalid_client", "Unknown client");
    if (!isAllowedRedirect(facade, redirectUri)) {
      console.warn(`[McpOAuth] authorize rejected redirect_uri=${redirectUri.slice(0, 300)}`);
      return oauthError(res, 400, "invalid_request", "redirect_uri not allowed");
    }
    const up = new URL(`${cfg.issuer}authorize`);
    for (const [k, v] of Object.entries(q)) {
      if (typeof v === "string" && k !== "redirect_uri" && k !== "state") up.searchParams.set(k, v);
    }
    if (!up.searchParams.has("audience")) up.searchParams.set("audience", cfg.audience);
    up.searchParams.set("redirect_uri", callbackUrl);
    up.searchParams.set("state", sealState(facade, { r: redirectUri, s: typeof q.state === "string" ? q.state : undefined }));
    res.setHeader("Cache-Control", "no-store");
    res.redirect(302, up.toString());
  });

  // Auth0 returns here; forward code/error to the client's redirect with `iss` (RFC 9207).
  app.get("/oauth/mcp/callback", (req: Request, res: Response) => {
    const q = req.query as Record<string, unknown>;
    const st = openState(facade, String(q.state ?? ""));
    if (!st) return oauthError(res, 400, "invalid_request", "Sign-in expired or was tampered with. Try connecting again.");
    const out = new URL(st.r);
    for (const k of ["code", "error", "error_description", "error_uri"]) {
      if (typeof q[k] === "string") out.searchParams.set(k, q[k] as string);
    }
    if (st.s !== undefined) out.searchParams.set("state", st.s);
    out.searchParams.set("iss", facadeIssuer(cfg));
    res.setHeader("Cache-Control", "no-store");
    res.redirect(302, out.toString());
  });

  // Token proxy: same request to Auth0, with the shared client's secret added server-side.
  app.post("/oauth/token", async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const grant = String(body.grant_type ?? "");
    if (grant !== "authorization_code" && grant !== "refresh_token") {
      return oauthError(res, 400, "unsupported_grant_type", "Only authorization_code and refresh_token are supported");
    }
    if (body.client_id && String(body.client_id) !== facade.clientId) {
      return oauthError(res, 401, "invalid_client", "Unknown client");
    }
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) {
      if (k === "client_secret" || v === undefined || v === null || typeof v === "object") continue;
      form.set(k, String(v));
    }
    form.set("client_id", facade.clientId);
    // Codes were issued to our callback, so Auth0 must see that redirect_uri.
    if (grant === "authorization_code") form.set("redirect_uri", callbackUrl);
    if (facade.clientSecret) form.set("client_secret", facade.clientSecret);
    try {
      const upstream = await fetchImpl(`${cfg.issuer}oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await upstream.text();
      res.status(upstream.status);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("content-type", upstream.headers.get("content-type") || "application/json");
      res.send(text);
    } catch {
      oauthError(res, 502, "temporarily_unavailable", "Papr sign-in is unreachable. Try again.");
    }
  });
}
