/**
 * apps.papr.ai API keys: the vault is the only copy. Lists yours and shared-with-you keys,
 * saves with the right sharing, surfaces refusals, and never reads values back.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const runtimeFetch = vi.hoisted(() => vi.fn());
vi.mock("./memoryRuntimeClient.js", () => ({ runtimeFetch }));
vi.mock("../../utils/cloudApiClient.js", () => ({ getMemoryServerBaseUrl: () => "https://memory.test" }));

import { runVault, toCustomKey } from "./cloudAppVault.js";

const ok = (json: unknown, status = 200) => ({ ok: status < 400, status, json: async () => json });
const me = { token: "r:web", userId: "U1" };
afterEach(() => vi.clearAllMocks());

describe("list", () => {
  it("marks yours editable and teammates' read-only, hides Papr's own credentials", async () => {
    runtimeFetch.mockResolvedValue(ok({ keys: [
      { name: "STRIPE_KEY", syncedAt: "2026-12-01T00:00:00Z", shareScope: "namespace", ownerUserId: "u1", permission: "ask" },
      { name: "NEON_URL", syncedAt: "2026-12-02T00:00:00Z", shareScope: "org", ownerUserId: "bob", clientAccess: "client" },
      { name: "PAPR_API_KEY", syncedAt: "2026-12-02T00:00:00Z", ownerUserId: "u1" },
    ] }));
    const keys = (await runVault(me, "vault:list", {})) as Array<Record<string, unknown>>;
    expect(keys.map((k) => k.name)).toEqual(["STRIPE_KEY", "NEON_URL"]);
    expect(keys[0]).toMatchObject({ id: "STRIPE_KEY", vaultOrigin: "local", vaultAudience: "namespace", permission: "ask" });
    expect(keys[1]).toMatchObject({ vaultOrigin: "shared", sharedOwnerUserId: "bob", sharedShareScope: "org", clientAccess: "client" });
    const [url, init] = runtimeFetch.mock.calls[0];
    expect(url).toBe("https://memory.test/v1/cloud/vault/keys?scope=context");
    expect(init.headers["X-Session-Token"]).toBe("r:web");
  });

  it("a desktop sign-in reads as oauth, a pasted key as manual", () => {
    expect(toCustomKey({ name: "OPENAI_API_KEY", ownerUserId: "u1", source: "oauth" }, "u1")).toMatchObject({ source: "oauth", managedBy: "oauth" });
    expect(toCustomKey({ name: "OPENAI_API_KEY", ownerUserId: "u1", source: "apikey" }, "u1")).toMatchObject({ source: "manual" });
  });

  it("an older vault without owner labels reads as yours", () => {
    expect(toCustomKey({ name: "A_KEY" }, "u1")).toMatchObject({ vaultOrigin: "local", vaultAudience: "user" });
  });
});

describe("save", () => {
  it("adds with sharing, member list and org target", async () => {
    runtimeFetch.mockResolvedValue(ok({ synced: 1, created: ["MY_KEY"], conflicts: [] }));
    await runVault(me, "vault:add", { name: "my_key", value: " sk-1 ", permission: "always", vaultAudience: "members",
      vaultAudienceMemberIds: ["b"], orgScope: "organization", organizationId: "org2" });
    const body = JSON.parse(runtimeFetch.mock.calls[0][1].body);
    expect(runtimeFetch.mock.calls[0][0]).toBe("https://memory.test/v1/cloud/vault/sync");
    expect(body.keys[0]).toEqual({ name: "MY_KEY", value: "sk-1", source: "manual", clientAccess: "server", shareScope: "members",
      permission: "always_allow", allowedUserIds: ["b"], targetOrgId: "org2" });
  });

  it("a change without the value asks for it (values never come back from the vault)", async () => {
    await expect(runVault(me, "vault:update", { name: "MY_KEY", vaultAudience: "org" })).rejects.toMatchObject({ code: "value_required" });
    expect(runtimeFetch).not.toHaveBeenCalled();
  });

  it("a name a teammate already shares is refused in plain words", async () => {
    runtimeFetch.mockResolvedValue(ok({ synced: 0, conflicts: [{ name: "MY_KEY", reason: "name_taken", ownerUserId: "bob" }] }));
    await expect(runVault(me, "vault:add", { name: "MY_KEY", value: "x", vaultAudience: "org" })).rejects.toMatchObject({ code: "conflict" });
  });

  it("bad names never reach the vault", async () => {
    await expect(runVault(me, "vault:add", { name: "1BAD", value: "x" })).rejects.toMatchObject({ code: "invalid_name" });
    expect(runtimeFetch).not.toHaveBeenCalled();
  });
});

it("delete sends the key's sharing so the right copy goes", async () => {
  runtimeFetch.mockResolvedValue(ok({ deleted: ["MY_KEY"] }));
  await runVault(me, "vault:delete", { name: "MY_KEY", vaultAudience: "namespace" });
  expect(JSON.parse(runtimeFetch.mock.calls[0][1].body)).toEqual({ keys: [{ name: "MY_KEY", shareScope: "namespace" }] });
});

it("a key someone else owns is not deleted, and says so", async () => {
  runtimeFetch.mockResolvedValue(ok({ deleted: [], not_found: [] }));
  await expect(runVault(me, "vault:delete", { name: "THEIR_KEY", vaultAudience: "namespace" })).rejects.toMatchObject({ code: "not_owner" });
});

it("a key that is already gone counts as deleted", async () => {
  runtimeFetch.mockResolvedValue(ok({ deleted: [], not_found: ["OLD_KEY"] }));
  await expect(runVault(me, "vault:delete", { name: "old_key" })).resolves.toEqual({ success: true });
});
