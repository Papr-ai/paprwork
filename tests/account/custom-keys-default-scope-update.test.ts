import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const userData = await fs.mkdtemp(path.join(os.tmpdir(), "papr-keys-scope-"));

vi.mock("electron", () => {
  const m = {
    app: { getPath: () => userData },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s: string) => Buffer.from(s),
      decryptString: (b: Buffer) => b.toString(),
    },
  };
  return { ...m, default: m };
});

const { CustomKeysStorage } = await import("../../src/core/storage/CustomKeysStorage.js");

afterAll(async () => {
  await fs.rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("CustomKeysStorage default-scope keys", () => {
  it("updates a key saved without orgScope instead of throwing (MCP sign-in saves twice)", async () => {
    const store = new CustomKeysStorage();
    await store.initialize();
    await store.setActiveOrganization("org-a");

    const input = { name: "MCP_LUCID_OAUTH", value: "{\"v\":1}", source: "oauth" as const, managedBy: "oauth" as const };
    await store.addKey(input);
    await expect(store.addKey({ ...input, value: "{\"v\":2}" })).resolves.toBeTruthy();
    expect(await store.getKeyByName("MCP_LUCID_OAUTH")).toBe("{\"v\":2}");
  });

  it("saves a new key without orgScope to the active org only", async () => {
    const store = new CustomKeysStorage();
    await store.initialize();
    await store.setActiveOrganization("org-a");
    await store.addKey({ name: "NEW_DEFAULT_KEY", value: "v1" });
    const meta = (await store.listKeys()).find((k) => k.name === "NEW_DEFAULT_KEY");
    expect(meta?.orgScope).toBe("organization");
    expect(meta?.organizationId).toBe("org-a");
    await store.setActiveOrganization("org-b");
    expect(await store.getKeyByName("NEW_DEFAULT_KEY")).toBeNull();
  });

  it("keeps an all-orgs key in the shared vault when updated without orgScope", async () => {
    const store = new CustomKeysStorage();
    await store.initialize();
    await store.setActiveOrganization("org-a");
    await store.addKey({ name: "SHARED_KEY", value: "v1", orgScope: "all" });
    await expect(store.addKey({ name: "SHARED_KEY", value: "v2" })).resolves.toBeTruthy();
    const meta = (await store.listKeys()).find((k) => k.name === "SHARED_KEY");
    expect(meta?.orgScope).toBe("all");
    expect(await store.getKeyByName("SHARED_KEY")).toBe("v2");
  });
});
