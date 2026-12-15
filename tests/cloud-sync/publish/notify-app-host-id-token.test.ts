import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const idToken = vi.hoisted(() => vi.fn());
vi.mock("../../../src/gateway/utils/googleIdToken.js", () => ({
  fetchGoogleIdentityToken: idToken,
}));
vi.mock("../../../src/core/utils/serviceSecrets.js", () => ({
  getServiceSecret: () => "host-key",
}));

import {
  notifyCloudAppAccessUpdated,
  notifyCloudAppRevisionUpdated,
} from "../../../src/gateway/services/cloudSync/notifyCloudAppRevision.js";

const fetchMock = vi.fn();

beforeEach(() => {
  process.env.PAPR_CLOUD_APPS_HOST = "https://apps.papr.ai";
  fetchMock.mockResolvedValue({ ok: true });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  delete process.env.PAPR_CLOUD_APPS_HOST;
  fetchMock.mockReset();
  idToken.mockReset();
  vi.unstubAllGlobals();
});

const route = { namespaceId: "ns", slug: "app" };

describe.each([
  ["app-access-updated", () => notifyCloudAppAccessUpdated(route)],
  ["app-revision-updated", () => notifyCloudAppRevisionUpdated(route)],
])("%s", (path, send) => {
  it("sends the host key and a Google ID token for the app host", async () => {
    idToken.mockResolvedValue("google-token");
    await send();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://apps.papr.ai/internal/${path}`);
    expect(idToken).toHaveBeenCalledWith(url);
    expect(init.headers).toMatchObject({
      "X-Cloud-App-Host-Key": "host-key",
      Authorization: "Bearer google-token",
    });
  });

  it("still sends the key alone when no token is available (off Cloud Run)", async () => {
    idToken.mockResolvedValue(null);
    await send();
    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers["X-Cloud-App-Host-Key"]).toBe("host-key");
    expect(headers).not.toHaveProperty("Authorization");
  });
});
