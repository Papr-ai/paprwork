import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/gateway/services/cloudDirect/cloudDirectDb.js", () => ({
  setCloudDirectCredentials: vi.fn(),
}));
import fs from "fs/promises";
import os from "os";
import path from "path";
import { seedCloudDatabaseRegistry } from "../../src/gateway/services/cloudAgentGateway/seedCloudDatabaseRegistry.js";

// #1188: the hydrated namespace registry carries the publisher's absolute path
// (here ~/Papr-dev3). Seeding must point it inside the run, or a Maintainer's
// migration file is written outside the session and never reaches the app repo.
describe("seedCloudDatabaseRegistry", () => {
  it("rewrites a hydrated record's desktop localPath into the run", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "seed-reg-"));
    const paprHome = path.join(tmp, "Papr", "orgs", "O", "namespaces", "N");
    const desktop = "/Users/x/Papr-dev3/orgs/O/namespaces/N/data/databases/team-data-680/data.db";
    await fs.mkdir(path.join(paprHome, "data"), { recursive: true });
    await fs.writeFile(
      path.join(paprHome, "data", "databases.json"),
      JSON.stringify({
        version: 1,
        databases: { "db-4f9d137f": { dbId: "db-4f9d137f", localPath: desktop, label: "Team Data 680", status: "active" } },
      }),
    );
    await seedCloudDatabaseRegistry(
      {
        appId: "app-1",
        tursoSources: [
          {
            syncKey: "db-4f9d137f",
            dbPath: "data/databases/team-data-680/data.db",
            databaseShortName: "d-4f9d137f",
            databaseUrl: "libsql://d-4f9d137f.example",
            authToken: "t",
          },
        ],
        linkedSources: [],
      } as never,
      paprHome,
      { cloudDirect: true },
    );
    const reg = JSON.parse(await fs.readFile(path.join(paprHome, "data", "databases.json"), "utf8"));
    expect(reg.databases["db-4f9d137f"].localPath).toBe(
      path.join(paprHome, "data/databases/team-data-680/data.db"),
    );
    expect(reg.databases["db-4f9d137f"].label).toBe("Team Data 680");
  });
});
