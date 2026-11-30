import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { McpEndpointConfig } from "./config.js";
import { registerProtectedResourceMetadata } from "./auth.js";
import { facadeIssuer, isAllowedRedirect, loadOAuthFacadeConfig, openState, sealState, registerOAuthFacade, type OAuthFacadeConfig } from "./oauthFacade.js";

let server: Server;
let base = "";
const upstream: Array<{ url: string; body: string }> = [];
const facade: OAuthFacadeConfig = { clientId: "shared-client", clientSecret: "s3cret", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] };

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cfg: McpEndpointConfig = { resourceUrl: `${base}/mcp`, issuer: "https://papr.auth0.com/", audience: `${base}/mcp`, appsBaseUrl: "https://apps.papr.ai", loopbackPort: 0 };
  const fakeFetch = (async (url: string, init: RequestInit) => {
    upstream.push({ url, body: String(init.body) });
    return new Response(JSON.stringify({ access_token: "at", token_type: "Bearer" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  registerOAuthFacade(app, cfg, facade, fakeFetch);
  registerProtectedResourceMetadata(app, cfg, facadeIssuer(cfg));
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("OAuth facade (one shared Auth0 client)", () => {
  it("points the agent at this server, which sends sign-in to Auth0", async () => {
    const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as { authorization_servers: string[] };
    expect(prm.authorization_servers).toEqual([base]);
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, string>;
    expect(as.issuer).toBe(base);
    expect(as.authorization_endpoint).toBe(`${base}/oauth/authorize`);
    expect(as.authorization_response_iss_parameter_supported).toBe(true);
    expect(as.registration_endpoint).toBe(`${base}/oauth/register`);
    expect(as.token_endpoint).toBe(`${base}/oauth/token`);
  });

  it("registration always returns the shared client, as a public client", async () => {
    const reg = async () =>
      (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }) })).json() as Promise<Record<string, unknown>>;
    const [a, b] = [await reg(), await reg()];
    expect(a.client_id).toBe("shared-client");
    expect(b.client_id).toBe("shared-client");
    expect(a.token_endpoint_auth_method).toBe("none");
    expect(a).not.toHaveProperty("client_secret");
  });

  it("rejects registration for redirect URIs the shared client doesn't allow", async () => {
    const res = await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
    expect(res.status).toBe(400);
  });

  it("token proxy adds the secret server-side and forwards PKCE", async () => {
    const res = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: "c1", code_verifier: "v1", redirect_uri: "https://claude.ai/api/mcp/auth_callback", client_id: "shared-client", client_secret: "attacker" }).toString(),
    });
    expect(res.status).toBe(200);
    const sent = new URLSearchParams(upstream[upstream.length - 1].body);
    expect(upstream[upstream.length - 1].url).toBe("https://papr.auth0.com/oauth/token");
    expect(sent.get("client_secret")).toBe("s3cret");
    expect(sent.get("code_verifier")).toBe("v1");
    expect(sent.get("redirect_uri")).toBe(`${base}/oauth/mcp/callback`);
  });

  it("token proxy rejects other clients and grants", async () => {
    const post = (b: Record<string, string>) => fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(b).toString() });
    expect((await post({ grant_type: "authorization_code", client_id: "other" })).status).toBe(401);
    expect((await post({ grant_type: "client_credentials", client_id: "shared-client" })).status).toBe(400);
  });

  it("allows Claude and ChatGPT callbacks by default, plus extras from env", () => {
    const prev = { id: process.env.PAPR_MCP_OAUTH_CLIENT_ID, extra: process.env.PAPR_MCP_OAUTH_REDIRECT_URIS };
    process.env.PAPR_MCP_OAUTH_CLIENT_ID = "shared-client";
    process.env.PAPR_MCP_OAUTH_REDIRECT_URIS = "https://agent.example/cb";
    const uris = loadOAuthFacadeConfig()?.redirectUris ?? [];
    expect(uris).toEqual(expect.arrayContaining(["https://claude.ai/api/mcp/auth_callback", "https://chatgpt.com/connector_platform_oauth_redirect", "https://agent.example/cb"]));
    if (prev.id === undefined) delete process.env.PAPR_MCP_OAUTH_CLIENT_ID; else process.env.PAPR_MCP_OAUTH_CLIENT_ID = prev.id;
    if (prev.extra === undefined) delete process.env.PAPR_MCP_OAUTH_REDIRECT_URIS; else process.env.PAPR_MCP_OAUTH_REDIRECT_URIS = prev.extra;
  });
});

describe("redirect allow-list", () => {
  const f: OAuthFacadeConfig = { clientId: "c", redirectUris: ["https://claude.ai/api/mcp/auth_callback"], redirectPrefixes: ["https://chatgpt.com/connector/oauth/"] };
  it("allows exact URIs and ChatGPT per-connector callbacks", () => {
    expect(isAllowedRedirect(f, "https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirect(f, "https://chatgpt.com/connector/oauth/abc_123-XYZ")).toBe(true);
  });
  it("rejects anything else under or beside the prefix", () => {
    for (const u of [
      "https://chatgpt.com/connector/oauth/",
      "https://chatgpt.com/connector/oauth/a/b",
      "https://chatgpt.com/connector/oauth/a?x=1",
      "https://chatgpt.com/connector/oauth/a#f",
      "https://chatgpt.com/connector/oauth/../evil",
      "http://chatgpt.com/connector/oauth/a",
      "https://chatgpt.com.evil.com/connector/oauth/a",
      "https://evil.example/cb",
    ]) expect(isAllowedRedirect(f, u)).toBe(false);
  });
});

describe("authorize/callback front door (RFC 9207)", () => {
  const go = (path: string) => fetch(`${base}${path}`, { redirect: "manual" });
  it("sends sign-in to Auth0 with our callback and a sealed state", async () => {
    const r = await go(`/oauth/authorize?client_id=shared-client&response_type=code&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}&state=abc&code_challenge=x&code_challenge_method=S256`);
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe("https://papr.auth0.com/authorize");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${base}/oauth/mcp/callback`);
    expect(loc.searchParams.get("code_challenge")).toBe("x");
    expect(loc.searchParams.get("audience")).toBe(`${base}/mcp`);
    expect(openState(facade, loc.searchParams.get("state")!)).toEqual({ r: "https://claude.ai/api/mcp/auth_callback", s: "abc" });
  });
  it("rejects unknown clients and redirects", async () => {
    expect((await go(`/oauth/authorize?client_id=other&redirect_uri=${encodeURIComponent("https://claude.ai/api/mcp/auth_callback")}`)).status).toBe(400);
    expect((await go(`/oauth/authorize?client_id=shared-client&redirect_uri=${encodeURIComponent("https://evil.example/cb")}`)).status).toBe(400);
  });
  it("callback returns code, original state and iss to the client", async () => {
    const st = sealState(facade, { r: "https://claude.ai/api/mcp/auth_callback", s: "abc" });
    const r = await go(`/oauth/mcp/callback?code=C1&state=${encodeURIComponent(st)}`);
    const loc = new URL(r.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe("https://claude.ai/api/mcp/auth_callback");
    expect(loc.searchParams.get("code")).toBe("C1");
    expect(loc.searchParams.get("state")).toBe("abc");
    expect(loc.searchParams.get("iss")).toBe(base);
  });
  it("callback forwards errors with iss, and refuses forged or expired state", async () => {
    const st = sealState(facade, { r: "https://claude.ai/api/mcp/auth_callback" });
    const loc = new URL((await go(`/oauth/mcp/callback?error=access_denied&state=${encodeURIComponent(st)}`)).headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("iss")).toBe(base);
    const forged = st.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    expect((await go(`/oauth/mcp/callback?code=C&state=${encodeURIComponent(forged)}`)).status).toBe(400);
    const old = sealState(facade, { r: "https://claude.ai/api/mcp/auth_callback" }, Date.now() - 3_600_000);
    expect((await go(`/oauth/mcp/callback?code=C&state=${encodeURIComponent(old)}`)).status).toBe(400);
  });
});
