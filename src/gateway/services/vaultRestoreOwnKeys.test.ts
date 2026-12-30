import { describe, expect, it, vi } from "vitest";
import { restoreOwnKeys, selectKeysToRestore } from "./VaultSyncService.js";
import { shouldPushKeyToCloud } from "../../core/storage/sharedVaultMirror.js";
import { mapCustomKeyMetadataToVaultEntry } from "../../core/utils/cloudReposScope.js";
import type { CustomKeyMetadata } from "../../core/storage/CustomKeysStorage.js";

describe("restore own vault keys onto a new device", () => {
  it("restores only keys missing here, case-insensitive, never overwriting", () => {
    const cloud = [
      { name: "ISR_POOL_KEY", value: "pool" },
      { name: "openai_api_key", value: "x" },
      { name: "EMPTY", value: "" },
      { name: "isr_pool_key", value: "dupe" },
    ];
    const out = selectKeysToRestore(cloud, new Set(["OPENAI_API_KEY"]));
    expect(out.map((k) => k.name)).toEqual(["ISR_POOL_KEY"]);
  });

  it("writes restored keys as editable owned keys with their sharing", async () => {
    const addKey = vi.fn().mockResolvedValue({});
    const restored = await restoreOwnKeys({ addKey } as never, [
      { name: "ISR_POOL_KEY", value: "pool", shareScope: "org", permission: "always_allow" },
      { name: "TEAM", value: "t", shareScope: "members", allowedUserIds: ["u1"] },
      { name: "ORPHAN", value: "o", shareScope: "members", allowedUserIds: [] },
      { name: "MINE", value: "m", shareScope: "user", permission: "ask", clientAccess: "client" },
    ]);
    expect(restored).toEqual(["ISR_POOL_KEY", "TEAM", "ORPHAN", "MINE"]);
    const calls = addKey.mock.calls.map((c) => c[0]);
    expect(calls[0]).toMatchObject({ name: "ISR_POOL_KEY", vaultAudience: "org", permission: "always" });
    expect(calls[0]).not.toHaveProperty("vaultOrigin");
    expect(calls[1]).toMatchObject({ vaultAudience: "members", vaultAudienceMemberIds: ["u1"] });
    expect(calls[2]).toMatchObject({ vaultAudience: "user" });
    expect(calls[3]).toMatchObject({ vaultAudience: "user", permission: "ask", clientAccess: "client" });
  });

  it("one failing key does not stop the rest", async () => {
    const addKey = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue({});
    const restored = await restoreOwnKeys({ addKey } as never, [
      { name: "A", value: "a", shareScope: "user" },
      { name: "B", value: "b", shareScope: "user" },
    ]);
    expect(restored).toEqual(["B"]);
  });
});

describe("This device only keys", () => {
  const meta = (over: Partial<CustomKeyMetadata>) =>
    ({ id: "k", name: "K", permission: "always", clientAccess: "server", createdAt: "", updatedAt: "", scope: "org", orgScope: "organization", vaultAudience: "user", ...over }) as CustomKeyMetadata;

  it("are never pushed to the cloud vault", () => {
    expect(shouldPushKeyToCloud(meta({ vaultAudience: "device" }))).toBe(false);
    expect(shouldPushKeyToCloud(meta({ vaultAudience: "user" }))).toBe(true);
    expect(shouldPushKeyToCloud(meta({ vaultOrigin: "shared", vaultAudience: "org" }))).toBe(false);
  });

  it("never map to a cloud share scope of device", () => {
    const entry = mapCustomKeyMetadataToVaultEntry({ meta: { name: "K", vaultAudience: "device" }, value: "v", source: "manual" });
    expect(entry.shareScope).toBe("user");
  });
});
