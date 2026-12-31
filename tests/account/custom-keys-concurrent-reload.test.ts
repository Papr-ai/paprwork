import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const userData = await fs.mkdtemp(path.join(os.tmpdir(), "papr-keys-reload-"));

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

describe("CustomKeysStorage: listing while adding", () => {
  // Repro (dev, vault restore): main handles each IPC message concurrently. A list
  // re-read the org file from disk while an add was writing it, put the old map back,
  // and the next add saved the old map: the key added in between was lost.
  it("never drops a key added while another request reloads the active org", async () => {
    const store = new CustomKeysStorage();
    await store.initialize();
    await store.setActiveOrganization("org-a");
    const names = Array.from({ length: 6 }, (_, i) => `RESTORED_${i}`);
    await Promise.all(
      names.flatMap((name) => [
        store.ensureOrganizationVault("org-a"),
        store.addKey({ name, value: "v", vaultAudience: "org" }),
        store.ensureOrganizationVault("org-a"),
      ]),
    );
    const listed = (await store.listKeys()).map((k) => k.name);
    for (const name of names) expect(listed).toContain(name);

    const fresh = new CustomKeysStorage();
    await fresh.initialize();
    await fresh.setActiveOrganization("org-a");
    const onDisk = (await fresh.listKeys()).map((k) => k.name);
    for (const name of names) expect(onDisk).toContain(name);
  });

  // Repro (dev, wiped-Mac test): after deleting keys, the gateway looked each name up;
  // getKeyByName reloaded the file on a miss mid-write and a deleted key came back.
  it("never resurrects a deleted key when a lookup misses at the same time", async () => {
    const store = new CustomKeysStorage();
    await store.initialize();
    await store.setActiveOrganization("org-b");
    const names = Array.from({ length: 6 }, (_, i) => `GONE_${i}`);
    const ids: string[] = [];
    for (const name of names) ids.push((await store.addKey({ name, value: "v", vaultAudience: "org" })).id);
    await Promise.all(
      ids.flatMap((id, i) => [
        store.getKeyByName(names[i]),
        store.deleteKey(id),
        store.getKeyByName(names[i]),
        store.getKeyByName("NEVER_EXISTED"),
      ]),
    );
    const fresh = new CustomKeysStorage();
    await fresh.initialize();
    await fresh.setActiveOrganization("org-b");
    const onDisk = (await fresh.listKeys()).map((k) => k.name);
    for (const name of names) expect(onDisk).not.toContain(name);
    expect((await store.listKeys()).map((k) => k.name).filter((n) => n.startsWith("GONE_"))).toEqual([]);
  });
});
