import { describe, expect, it, vi } from "vitest";
import { endParseSession, parseRestUrl } from "./endParseSession.js";
import { buildSessionCookie, buildSessionCookieForEmbeddedPreview, readCloudAppSessionFromCookie } from "./cloudAppHostCookies.js";

const okFetch = () => vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;

describe("endParseSession", () => {
  it("POSTs /logout with the session token", async () => {
    const f = okFetch();
    expect(await endParseSession("r:abc123", f)).toBe(true);
    const [url, init] = (f as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe(`${parseRestUrl()}/logout`);
    expect(init.method).toBe("POST");
    expect(init.headers["X-Parse-Session-Token"]).toBe("r:abc123");
  });

  it("skips empty tokens without calling Parse", async () => {
    const f = okFetch();
    expect(await endParseSession("  ", f)).toBe(false);
    expect(await endParseSession(null, f)).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("never throws when Parse is unreachable", async () => {
    const f = vi.fn(async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    await expect(endParseSession("r:abc123", f)).resolves.toBe(false);
  });

  it("derives the REST URL from the GraphQL URL", () => {
    expect(parseRestUrl({ PARSE_GRAPHQL_URL: "https://server-dev.papr.ai/graphql" } as NodeJS.ProcessEnv))
      .toBe("https://server-dev.papr.ai/parse");
    expect(parseRestUrl({ PARSE_SERVER_URL: "https://x.test/parse/" } as NodeJS.ProcessEnv)).toBe("https://x.test/parse");
  });
});

describe("session cookie webLogin flag", () => {
  process.env.PAPR_CLOUD_APP_COOKIE_SECRET ||= "test-secret-for-cookie-signing-0123456789";
  const read = (setCookie: string) => readCloudAppSessionFromCookie(setCookie.split(";")[0]);

  it("web sign-in cookies are marked, so web sign-out ends them", () => {
    expect(read(buildSessionCookie("r:web1", true, "u1"))?.webLogin).toBe(true);
  });

  it("desktop-bridge cookies are not marked, so web sign-out leaves the desktop session alone", () => {
    expect(read(buildSessionCookieForEmbeddedPreview("r:desk1", true, "u1"))?.webLogin).toBeUndefined();
  });
});
