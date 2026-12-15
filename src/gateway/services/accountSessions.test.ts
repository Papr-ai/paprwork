import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
const keys = vi.hoisted(() => ({ PAPR_SESSION_TOKEN: "r:thisdevice" as string | null }));
vi.mock("../utils/cloudApiClient.js", () => ({ cloudApiFetch: fetchMock }));
vi.mock("../utils/keyResolver.js", () => ({ getApiKey: async (n: keyof typeof keys) => keys[n] }));

import { AccountSessionsError, endOtherSessions, endSession, listSessions, sessionsErrorFromResponse } from "./accountSessions.js";

const ok = (body: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });

describe("accountSessions", () => {
  beforeEach(() => { fetchMock.mockReset(); keys.PAPR_SESSION_TOKEN = "r:thisdevice"; });

  it("names this device's session in X-Papr-Device-Session", async () => {
    fetchMock.mockResolvedValue(ok({ sessions: [] }));
    await listSessions();
    const [path, opts] = fetchMock.mock.calls[0];
    expect(path).toBe("/v1/cloud/account/sessions");
    expect(opts.headers).toEqual({ "X-Papr-Device-Session": "r:thisdevice" });
  });

  it("no session token: no device header", async () => {
    keys.PAPR_SESSION_TOKEN = null;
    fetchMock.mockResolvedValue(ok({ sessions: [] }));
    await listSessions();
    expect(fetchMock.mock.calls[0][1].headers).toEqual({});
  });

  it("end one / everywhere else hit the right routes", async () => {
    fetchMock.mockResolvedValue(ok({ ended: 1 }));
    await endSession("abc123XYZ");
    await endOtherSessions();
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1].method])).toEqual([
      ["/v1/cloud/account/sessions/abc123XYZ", "DELETE"],
      ["/v1/cloud/account/sessions/logout-others", "POST"],
    ]);
  });

  it("rejects ids that aren't a session id without calling the server", () => {
    expect(() => endSession("../users/me")).toThrow(AccountSessionsError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the server's message and code", () => {
    const e = sessionsErrorFromResponse(400, JSON.stringify({ detail: { code: "current_session", message: "That's this device." } }));
    expect([e.code, e.message]).toEqual(["current_session", "That's this device."]);
    expect(sessionsErrorFromResponse(404, "Not Found").code).toBe("unavailable");
    expect(sessionsErrorFromResponse(401, "").code).toBe("unauthorized");
  });
});
