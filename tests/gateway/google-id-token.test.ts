import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWK,
} from "jose";
import {
  checkInternalCaller,
  clearIdentityTokenCacheForTests,
  fetchGoogleIdentityToken,
  internalIdTokenMode,
  setIdTokenKeySetForTests,
} from "../../src/gateway/utils/googleIdToken.js";

const WRITER =
  "papr-app-repo-writer@gen-lang-client-0873281406.iam.gserviceaccount.com";
let privateKey: CryptoKey;
let otherKey: CryptoKey;

async function sign(
  claims: Record<string, unknown>,
  opts: { key?: CryptoKey; aud?: string; iss?: string; exp?: string } = {},
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(opts.iss ?? "https://accounts.google.com")
    .setAudience(opts.aud ?? "https://apps.papr.ai")
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "5m")
    .sign(opts.key ?? privateKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
  const jwk: JWK = {
    ...(await exportJWK(pair.publicKey)),
    kid: "k1",
    alg: "RS256",
  };
  setIdTokenKeySetForTests(createLocalJWKSet({ keys: [jwk] }));
});

afterEach(() => {
  delete process.env.PAPR_INTERNAL_ID_TOKEN_MODE;
  delete process.env.PAPR_INTERNAL_ALLOWED_CALLERS;
  delete process.env.K_SERVICE;
  vi.unstubAllGlobals();
  clearIdentityTokenCacheForTests();
});

describe("checkInternalCaller", () => {
  test("accepts a Google token from one of our service accounts", async () => {
    const token = await sign({ email: WRITER, email_verified: true });
    expect(await checkInternalCaller(`Bearer ${token}`)).toEqual({
      ok: true,
      email: WRITER,
    });
  });

  test("rejects a missing header (a stolen host key alone is not enough)", async () => {
    expect((await checkInternalCaller(undefined)).ok).toBe(false);
  });

  test("rejects a valid Google token from someone else's service account", async () => {
    const token = await sign({
      email: "attacker@evil-project.iam.gserviceaccount.com",
      email_verified: true,
    });
    const res = await checkInternalCaller(`Bearer ${token}`);
    expect(res).toMatchObject({ ok: false });
  });

  test("accepts the app host's run.app address as audience (memory dev, gateway dev call it)", async () => {
    const token = await sign(
      { email: WRITER, email_verified: true },
      { aud: "https://papr-cloud-app-host-dev-223473570766.us-west1.run.app" },
    );
    expect((await checkInternalCaller(`Bearer ${token}`)).ok).toBe(true);
  });

  test("rejects a token minted for another audience", async () => {
    const token = await sign(
      { email: WRITER, email_verified: true },
      { aud: "https://memory.papr.ai" },
    );
    expect((await checkInternalCaller(`Bearer ${token}`)).ok).toBe(false);
  });

  test("rejects a token signed by a different key", async () => {
    const token = await sign(
      { email: WRITER, email_verified: true },
      { key: otherKey },
    );
    expect((await checkInternalCaller(`Bearer ${token}`)).ok).toBe(false);
  });

  test("rejects a non-Google issuer and an expired token", async () => {
    const wrongIss = await sign(
      { email: WRITER, email_verified: true },
      { iss: "https://evil.example" },
    );
    const expired = await sign(
      { email: WRITER, email_verified: true },
      { exp: "-1m" },
    );
    expect((await checkInternalCaller(`Bearer ${wrongIss}`)).ok).toBe(false);
    expect((await checkInternalCaller(`Bearer ${expired}`)).ok).toBe(false);
  });

  test("rejects an unverified email", async () => {
    const token = await sign({ email: WRITER, email_verified: false });
    expect((await checkInternalCaller(`Bearer ${token}`)).ok).toBe(false);
  });

  test("allowed callers can be overridden by env", async () => {
    process.env.PAPR_INTERNAL_ALLOWED_CALLERS =
      "other@x.iam.gserviceaccount.com";
    const token = await sign({ email: WRITER, email_verified: true });
    expect((await checkInternalCaller(`Bearer ${token}`)).ok).toBe(false);
  });
});

describe("internalIdTokenMode", () => {
  test("defaults to report so rollout never breaks callers", () => {
    expect(internalIdTokenMode()).toBe("report");
    process.env.PAPR_INTERNAL_ID_TOKEN_MODE = "enforce";
    expect(internalIdTokenMode()).toBe("enforce");
    process.env.PAPR_INTERNAL_ID_TOKEN_MODE = "bogus";
    expect(internalIdTokenMode()).toBe("report");
  });
});

describe("fetchGoogleIdentityToken", () => {
  test("off Cloud Run returns null without calling the metadata server", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await fetchGoogleIdentityToken(
        "https://apps.papr.ai/internal/db-changed",
      ),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("on Cloud Run asks metadata for the target origin and caches", async () => {
    process.env.K_SERVICE = "app-repo-writer";
    const fetchMock = vi.fn(async () => new Response("tok-123"));
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await fetchGoogleIdentityToken(
        "https://apps.papr.ai/internal/db-changed",
      ),
    ).toBe("tok-123");
    expect(
      await fetchGoogleIdentityToken(
        "https://apps.papr.ai/internal/app-repo-committed",
      ),
    ).toBe("tok-123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      `audience=${encodeURIComponent("https://apps.papr.ai")}`,
    );
  });
});
