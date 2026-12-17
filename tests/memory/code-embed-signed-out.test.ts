import { describe, expect, it, vi } from "vitest";
import { codeCloudClient } from "../../src/core/tools/codeEmbed/runtime.js";

describe("code search cloud client while sign-in is required", () => {
  it("returns no client and never reads the key while the key is revoked", async () => {
    const getKey = vi.fn(async () => "revoked-key");
    const cloud = codeCloudClient(getKey, () => true);
    expect(await cloud()).toBeNull();
    expect(getKey).not.toHaveBeenCalled();
  });

  it("gives a client again once the person signs back in", async () => {
    let signedOut = true;
    const cloud = codeCloudClient(async () => "fresh-key", () => signedOut);
    expect(await cloud()).toBeNull();
    signedOut = false;
    const c = await cloud();
    expect(c).not.toBeNull();
    expect(typeof c?.post).toBe("function");
  });

  it("returns no client when there is no key at all", async () => {
    expect(await codeCloudClient(async () => null, () => false)()).toBeNull();
  });
});
