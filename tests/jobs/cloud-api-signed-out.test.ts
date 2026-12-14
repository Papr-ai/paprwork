/**
 * Once main says only a fresh sign-in fixes the Papr key, no cloud call leaves the desktop:
 * cloudApiFetch answers 401 locally. Covers every background loop at once (2026-12-14).
 */
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../src/gateway/services/notifications/rootConditions.js", () => ({ paprSignedIn: vi.fn(), paprSignedOut: vi.fn() }));
vi.mock("../../src/gateway/utils/cloudClientVersion.js", () => ({ cloudClientVersionHeaders: () => ({}), noteCloudUpdateRequired: vi.fn() }));
vi.mock("undici", () => ({ Agent: class {} }));
vi.mock("../../src/gateway/utils/keyResolver.js", () => ({ getPaprApiKey: vi.fn(async () => "sk-test") }));

const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
vi.stubGlobal("fetch", fetchSpy);

const { cloudApiFetch } = await import("../../src/gateway/utils/cloudApiClient.js");
const refresh = await import("../../src/gateway/utils/paprApiKeyRefresh.js");

describe("cloudApiFetch while sign-in is required", () => {
  afterEach(() => {
    refresh.resetPaprApiKeyRefreshStateForTests();
    fetchSpy.mockClear();
  });

  test("answers 401 locally without calling memory", async () => {
    refresh.markPaprSignInRequired();
    const res = await cloudApiFetch("/v1/cloud/runtime/heartbeat", { method: "POST", body: {}, skipActingUser: true });
    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("calls memory again after signing back in", async () => {
    refresh.markPaprSignInRequired();
    refresh.clearPaprSignInRequired();
    const res = await cloudApiFetch("/v1/cloud/runtime/heartbeat", { method: "POST", body: {}, skipActingUser: true });
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("request-scoped keys still go out", async () => {
    refresh.markPaprSignInRequired();
    await cloudApiFetch("/v1/cloud/apps/accessible", { apiKey: "sk-caller", skipActingUser: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
