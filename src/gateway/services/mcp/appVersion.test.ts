import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../appRuntime/gcsSharedCache.js", () => ({ gcsCacheGet: vi.fn(async () => null), gcsCachePut: vi.fn() }));

import { appVersion, bumpAppVersion, resetAppVersions } from "./appVersion.js";

const ref = { namespaceId: "ns1", slug: "notes" };

describe("app data version (card auto-refresh)", () => {
  beforeEach(() => resetAppVersions());

  it("is 0 until Claude changes the app, then moves on every change", async () => {
    expect(await appVersion(ref, 1_000, async () => null)).toBe(0);
    const v1 = bumpAppVersion(ref, 2_000);
    expect(await appVersion(ref, 2_001, async () => null)).toBe(v1);
    const v2 = bumpAppVersion(ref, 2_000);
    expect(v2).toBeGreaterThan(v1);
    expect(await appVersion(ref, 2_002, async () => null)).toBe(v2);
  });

  it("sees a bump made on another app-host instance (shared cache)", async () => {
    expect(await appVersion(ref, 1_000, async () => ({ content: "5000", contentType: "text/plain", freshUntil: 0 }))).toBe(5000);
  });

  it("keeps apps apart", async () => {
    bumpAppVersion(ref, 3_000);
    expect(await appVersion({ namespaceId: "ns1", slug: "other" }, 3_001, async () => null)).toBe(0);
  });
});
