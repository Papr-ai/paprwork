import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { CloudSessionRejectedError } from "./cloudAppPublishClient.js";
import { buildSessionCookie } from "./cloudAppHostCookies.js";
import { respondIfCookieSessionDead, respondIfSessionEnded } from "./cloudAppHostSessionEnded.js";

beforeAll(() => {
  process.env.PAPR_CLOUD_APP_COOKIE_SECRET ??= "test-cookie-secret-test-cookie-secret";
});

function reqWithCookie(cookie?: string): Request {
  return {
    protocol: "https",
    headers: cookie ? { cookie } : {},
    originalUrl: "/a3huiyLYcU/gtm-gap-audit-report/",
  } as unknown as Request;
}

function fakeRes() {
  const res = {
    headersSent: false,
    statusCode: 200,
    body: undefined as unknown,
    location: "",
    cookies: [] as string[],
    append: vi.fn((_k: string, v: string) => res.cookies.push(v)),
    status: vi.fn((c: number) => { res.statusCode = c; return res; }),
    json: vi.fn((b: unknown) => { res.body = b; return res; }),
    redirect: vi.fn((c: number, l: string) => { res.statusCode = c; res.location = l; }),
  };
  return res;
}

const cookieFor = (token: string) =>
  buildSessionCookie(token, true).split(";")[0];
const rejected = new CloudSessionRejectedError("Resolve app failed (401)");

describe("respondIfSessionEnded", () => {
  it("sends a page load with a dead session to sign-in and clears the cookie", async () => {
    const res = fakeRes();
    const handled = await respondIfSessionEnded(
      reqWithCookie(cookieFor("r:dead")), res as unknown as Response, rejected, { html: true }, async () => null,
    );
    expect(handled).toBe(true);
    expect(res.statusCode).toBe(302);
    expect(res.location).toBe("/auth/login?returnTo=" + encodeURIComponent("/a3huiyLYcU/gtm-gap-audit-report/"));
    expect(res.cookies.some((c) => c.startsWith("papr_session=;"))).toBe(true);
  });

  it("answers API calls with 401 session_ended and a login URL", async () => {
    const res = fakeRes();
    await respondIfSessionEnded(reqWithCookie(cookieFor("r:dead")), res as unknown as Response, rejected, {}, async () => null);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: "session_ended", authenticated: false });
  });

  it("leaves a live session alone (no sign-in loop)", async () => {
    const res = fakeRes();
    const handled = await respondIfSessionEnded(
      reqWithCookie(cookieFor("r:live")), res as unknown as Response, rejected, { html: true }, async () => ({ objectId: "u1" }),
    );
    expect(handled).toBe(false);
    expect(res.cookies).toHaveLength(0);
  });

  it("ignores other errors and requests without a session cookie", async () => {
    const validate = vi.fn(async () => null);
    expect(await respondIfSessionEnded(reqWithCookie(cookieFor("r:dead")), fakeRes() as unknown as Response, new Error("boom"), {}, validate)).toBe(false);
    expect(await respondIfSessionEnded(reqWithCookie(), fakeRes() as unknown as Response, rejected, {}, validate)).toBe(false);
    expect(validate).not.toHaveBeenCalled();
  });
});

describe("respondIfCookieSessionDead (access check denial)", () => {
  it("answers 401 session_ended when the cookie session is dead", async () => {
    const res = fakeRes();
    expect(await respondIfCookieSessionDead(reqWithCookie(cookieFor("r:dead")), res as unknown as Response, {}, async () => null)).toBe(true);
    expect(res.statusCode).toBe(401);
    expect(res.body).toMatchObject({ error: "session_ended" });
  });

  it("leaves a live session's denial alone", async () => {
    const res = fakeRes();
    expect(await respondIfCookieSessionDead(reqWithCookie(cookieFor("r:live")), res as unknown as Response, {}, async () => ({ objectId: "u1" }))).toBe(false);
    expect(res.statusCode).toBe(200);
  });
});
