/**
 * #1188: cloud-direct writes from a cloud agent run must be reported so memory
 * can wake the app owner's desktop. Writes and migrations land in the log; the
 * gateway drains it once per run.
 */
import { createClient } from "@libsql/client";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gateway/services/DatabaseRegistryService.js", () => ({
  getDatabaseRegistryService: () => ({ getById: () => undefined, getByPath: () => undefined }),
  resolveTursoDatabaseNameForSource: () => "d-4f9d137f",
  tursoNameForRecord: () => "d-4f9d137f",
}));

describe("cloud-direct write log", () => {
  afterEach(async () => {
    const db = await import("../../src/gateway/services/cloudDirect/cloudDirectDb.js");
    db.setCloudDirectClientFactoryForTests(null);
    const log = await import("../../src/gateway/services/cloudDirect/cloudDirectWriteLog.js");
    log.drainCloudDirectWrites();
  });

  it("dedupes by database and clears on drain", async () => {
    const log = await import("../../src/gateway/services/cloudDirect/cloudDirectWriteLog.js");
    log.recordCloudDirectWrite("d-1");
    log.recordCloudDirectWrite("d-1", "db-1");
    log.recordCloudDirectWrite("d-2", "db-2");
    expect(log.drainCloudDirectWrites()).toEqual([
      { tursoShortName: "d-1", dbId: "db-1" },
      { tursoShortName: "d-2", dbId: "db-2" },
    ]);
    expect(log.drainCloudDirectWrites()).toEqual([]);
  });

  it("cloudDirectWrite and cloudDirectExec record the database; reads do not", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cd-log-"));
    const db = await import("../../src/gateway/services/cloudDirect/cloudDirectDb.js");
    const log = await import("../../src/gateway/services/cloudDirect/cloudDirectWriteLog.js");
    db.setCloudDirectClientFactoryForTests(async (name) =>
      createClient({ url: `file:${path.join(tmp, `${name}.db`)}` }),
    );
    const source = { id: "notes", dbId: "db-4f9d137f", dbPath: "data/databases/t/data.db" } as never;

    await db.cloudDirectExec(source, "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
    expect(log.drainCloudDirectWrites()).toEqual([{ tursoShortName: "d-4f9d137f", dbId: "db-4f9d137f" }]);

    await db.cloudDirectQuery(source, "SELECT * FROM notes");
    expect(log.drainCloudDirectWrites()).toEqual([]);

    await db.cloudDirectWrite(source, "INSERT INTO notes (body) VALUES (?)", ["x"]);
    expect(log.drainCloudDirectWrites()).toEqual([{ tursoShortName: "d-4f9d137f", dbId: "db-4f9d137f" }]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
