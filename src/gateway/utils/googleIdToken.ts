/**
 * Google identity tokens for service-to-service calls between our Cloud Run services.
 *
 * A shared header key (PAPR_CLOUD_APP_HOST_KEY) proves only that the caller knows the
 * key. If the key leaks, anyone can call /internal/*. A Google identity token proves
 * the caller is running as one of our service accounts, which cannot be stolen by
 * reading env vars or the vault.
 *
 * Caller: fetchGoogleIdentityToken(targetUrl) from the Cloud Run metadata server.
 * Receiver: checkInternalCaller(authorizationHeader) against Google's public keys.
 */

import { createRemoteJWKSet, jwtVerify } from "jose";

const ID_TOKEN_TTL_MS = 50 * 60 * 1000;
const idTokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Audience = origin of the target URL. Returns null off Cloud Run or on failure. */
export async function fetchGoogleIdentityToken(
  targetUrl: string,
): Promise<string | null> {
  if (!process.env.K_SERVICE) {
    return null;
  }
  let audience: string;
  try {
    audience = new URL(targetUrl).origin;
  } catch {
    return null;
  }
  const cached = idTokenCache.get(audience);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.token;
  }
  try {
    const resp = await fetch(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity" +
        `?audience=${encodeURIComponent(audience)}`,
      {
        headers: { "Metadata-Flavor": "Google" },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!resp.ok) {
      console.warn(`[IdToken] metadata identity fetch returned ${resp.status}`);
      return null;
    }
    const token = (await resp.text()).trim();
    if (!token) {
      return null;
    }
    idTokenCache.set(audience, {
      token,
      expiresAt: Date.now() + ID_TOKEN_TTL_MS,
    });
    return token;
  } catch (err) {
    console.warn(
      "[IdToken] metadata identity fetch failed:",
      (err as Error).message.slice(0, 120),
    );
    return null;
  }
}

/** Test-only. */
export function clearIdentityTokenCacheForTests(): void {
  idTokenCache.clear();
}

export type InternalIdTokenMode = "off" | "report" | "enforce";

const DEFAULT_CALLERS = [
  "cloud-run-webapp-sa@gen-lang-client-0873281406.iam.gserviceaccount.com",
  "papr-app-repo-writer@gen-lang-client-0873281406.iam.gserviceaccount.com",
  "papr-cloud-agent-gateway@gen-lang-client-0873281406.iam.gserviceaccount.com",
];
// Callers use the run.app address too (memory dev, agent gateway dev), and the
// token audience is the origin they called.
const DEFAULT_AUDIENCES = [
  "https://apps.papr.ai",
  "https://apps-dev.papr.ai",
  "https://papr-cloud-app-host-7dckb3v3oa-uw.a.run.app",
  "https://papr-cloud-app-host-dev-7dckb3v3oa-uw.a.run.app",
  "https://papr-cloud-app-host-223473570766.us-west1.run.app",
  "https://papr-cloud-app-host-dev-223473570766.us-west1.run.app",
];

function listEnv(name: string, fallback: string[]): string[] {
  const raw = process.env[name]?.trim();
  return raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : fallback;
}

/** report (default): verify and log, never block. enforce: require a valid token. */
export function internalIdTokenMode(): InternalIdTokenMode {
  const raw = process.env.PAPR_INTERNAL_ID_TOKEN_MODE?.trim().toLowerCase();
  return raw === "off" || raw === "enforce" ? raw : "report";
}

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
type KeySet = Parameters<typeof jwtVerify>[1];
let keySetOverride: KeySet | null = null;

/** Test-only: verify against a local key instead of Google's JWKS. */
export function setIdTokenKeySetForTests(keySet: KeySet | null): void {
  keySetOverride = keySet;
}

export type InternalCallerCheck =
  | { ok: true; email: string }
  | { ok: false; reason: string };

export async function checkInternalCaller(
  authorization: string | undefined,
): Promise<InternalCallerCheck> {
  const match = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? "");
  if (!match) {
    return { ok: false, reason: "no bearer token" };
  }
  try {
    jwks ??= createRemoteJWKSet(
      new URL("https://www.googleapis.com/oauth2/v3/certs"),
    );
    const { payload } = await jwtVerify(match[1], keySetOverride ?? jwks, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: listEnv("PAPR_INTERNAL_ID_TOKEN_AUDIENCES", DEFAULT_AUDIENCES),
    });
    const email = typeof payload.email === "string" ? payload.email : "";
    if (payload.email_verified !== true || !email) {
      return { ok: false, reason: "token has no verified email" };
    }
    if (
      !listEnv("PAPR_INTERNAL_ALLOWED_CALLERS", DEFAULT_CALLERS).includes(email)
    ) {
      return { ok: false, reason: `caller ${email} not allowed` };
    }
    return { ok: true, email };
  } catch (err) {
    return { ok: false, reason: (err as Error).message.slice(0, 120) };
  }
}
