/**
 * A revoked Papr key must not keep hitting the memory server: once main says only a fresh
 * sign-in can fix it, the run-lease call answers "unavailable" locally (2026-12-14: one desktop
 * sent ~500 rejected lease calls a minute with a revoked sk-org key).
 */
import { afterEach, describe, expect, test, vi } from "vitest";

const cloudApiFetch = vi.fn();
vi.mock("../../src/gateway/utils/cloudApiClient.js", () => ({ cloudApiFetch }));
vi.mock("../../src/gateway/services/notifications/rootConditions.js", () => ({ paprSignedIn: vi.fn(), paprSignedOut: vi.fn() }));

const { tryAcquireSchedulerRunLease } = await import("../../src/gateway/services/jobs/jobSchedulerRunLease.js");
const refresh = await import("../../src/gateway/utils/paprApiKeyRefresh.js");

describe("scheduler run lease when sign-in is required", () => {
  afterEach(() => {
    refresh.resetPaprApiKeyRefreshStateForTests();
    cloudApiFetch.mockReset();
  });

  test("does not call memory while the key is revoked", async () => {
    refresh.markPaprSignInRequired();
    const r = await tryAcquireSchedulerRunLease("job-1", "2026-12-14T00:00:00.000Z");
    expect(r).toEqual({ acquired: false, unavailable: true });
    expect(cloudApiFetch).not.toHaveBeenCalled();
  });

  test("calls memory again once the person signs back in", async () => {
    refresh.markPaprSignInRequired();
    refresh.clearPaprSignInRequired();
    cloudApiFetch.mockResolvedValue({ ok: true, json: async () => ({ acquired: true, runId: "r1" }) });
    const r = await tryAcquireSchedulerRunLease("job-1", "2026-12-14T00:00:00.000Z");
    expect(r).toEqual({ acquired: true, runId: "r1" });
    expect(cloudApiFetch).toHaveBeenCalledTimes(1);
  });
});
