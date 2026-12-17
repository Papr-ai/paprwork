import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { invalidatePaprIdentityKeys, PAPR_IDENTITY_KEYS } from "./paprIdentityKeys.js";

describe("invalidatePaprIdentityKeys", () => {
  it("drops the session token, not just the API key", () => {
    const seen: string[] = [];
    invalidatePaprIdentityKeys((n) => seen.push(n));
    expect(seen).toEqual([...PAPR_IDENTITY_KEYS]);
    expect(seen).toContain("PAPR_SESSION_TOKEN");
  });

  it("sign in, sign out and session refresh all use it", () => {
    const src = readFileSync(join(__dirname, "paprLogin.ts"), "utf8");
    // login complete, logout, session refresh
    expect(src.match(/invalidatePaprIdentityKeys\(invalidateKeyCache\)/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    const refresh = src.slice(src.indexOf("async function refreshSessionTokenOnce"), src.indexOf("Session token refreshed successfully"));
    expect(refresh).toContain("invalidatePaprIdentityKeys(invalidateKeyCache)");
  });
});
