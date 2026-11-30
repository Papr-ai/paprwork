import { promises as fsp } from "fs";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseRegistryService } from "../../src/gateway/services/DatabaseRegistryService.js";

const record = (dbId: string, localPath: string) => ({
  dbId,
  localPath,
  tursoShortName: `d-${dbId.slice(3)}`,
  isolation: "shared" as const,
  status: "active" as const,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

describe("DatabaseRegistryService reload during save", () => {
  let tmp = "";
  afterEach(async () => {
    vi.restoreAllMocks();
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true });
  });

  it("a reload that starts while a save is writing keeps the saved change", async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "papr-registry-race-"));
    const dataDir = path.join(tmp, "data");
    const appsDir = path.join(tmp, "apps");
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(appsDir, { recursive: true });
    const dbId = "db-aaaa1111";
    await fsp.writeFile(
      path.join(dataDir, "databases.json"),
      JSON.stringify({
        version: 1,
        databases: {
          [dbId]: record(dbId, path.join(dataDir, "databases", "x", "data.db")),
          "db-bbbb2222": record("db-bbbb2222", path.join(dataDir, "databases", "y", "data.db")),
        },
      }),
    );

    const registry = new DatabaseRegistryService(dataDir, appsDir);
    await registry.initialize();

    // Busy CI: the save's write is slow, and the reload's read returns late.
    // The reload reads the file before the save renames it (old contents) but
    // its result lands after the save finished.
    const realWrite = fs.promises.writeFile.bind(fs.promises);
    const realRead = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, "writeFile").mockImplementation(async (...args: unknown[]) => {
      await new Promise((r) => setTimeout(r, 40));
      return (realWrite as (...a: unknown[]) => Promise<void>)(...args);
    });
    vi.spyOn(fs.promises, "readFile").mockImplementation(async (...args: unknown[]) => {
      const out = await (realRead as (...a: unknown[]) => Promise<unknown>)(...args);
      await new Promise((r) => setTimeout(r, 120));
      return out as never;
    });

    const saving = registry.assignSyncMode(dbId, "cloud-direct");
    await new Promise((r) => setTimeout(r, 5));
    await registry.initialize();
    await saving;
    vi.restoreAllMocks();

    expect(registry.getById(dbId)?.syncMode, "in-memory copy after the reload").toBe("cloud-direct");
    // Any later save writes the in-memory copy back to disk.
    await registry.assignSyncMode("db-bbbb2222", "replica");
    const onDisk = JSON.parse(await fsp.readFile(path.join(dataDir, "databases.json"), "utf8"));
    expect(onDisk.databases[dbId].syncMode, "on disk after the next save").toBe("cloud-direct");
  });
});
