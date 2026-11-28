/** #1105: a draft migration deleted from the app folder isn't proposed again from the registry copy. */
import { afterEach, describe, expect, it } from "vitest";
import { promises as fs } from "fs";
import os from "os";
import path from "path";

import {
  APP_FOLDER_MIRROR_MANIFEST,
  trackAppFolderMirror,
} from "../../../src/gateway/services/syncV3/syncPulledSchemaOwnerMigrations.js";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await fs.rm(r, { recursive: true, force: true });
});

async function registry(files: string[], manifest?: string[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "papr-mirror-"));
  roots.push(dir);
  for (const f of files) await fs.writeFile(path.join(dir, f), "SELECT 1;\n");
  if (manifest) await fs.writeFile(path.join(dir, APP_FOLDER_MIRROR_MANIFEST), JSON.stringify(manifest));
  return dir;
}
const ls = async (d: string) => (await fs.readdir(d)).filter((f) => f.endsWith(".sql")).sort();
const ledger = (...ids: string[]) => async () => new Set(ids);

describe("app-folder mirror", () => {
  it("records what it mirrored", async () => {
    const dir = await registry(["0023_a.sql", "0024_b.sql"]);
    await trackAppFolderMirror(dir, "/x/data.db", ["0024_b.sql"], ["0024_b.sql"], false, ledger());
    expect(JSON.parse(await fs.readFile(path.join(dir, APP_FOLDER_MIRROR_MANIFEST), "utf8"))).toEqual(["0024_b.sql"]);
  });

  it("a deleted draft that never ran moves to _quarantine", async () => {
    const dir = await registry(["0023_a.sql", "0024_drop.sql"], ["0024_drop.sql"]);
    const removed = await trackAppFolderMirror(dir, "/x/data.db", [], [], true, ledger("0023_a"));
    expect(removed).toEqual(["0024_drop.sql"]);
    expect(await ls(dir)).toEqual(["0023_a.sql"]);
    expect(await fs.readdir(path.join(dir, "_quarantine"))).toEqual(["0024_drop.sql.deleted"]);
  });

  it("an applied migration stays (history)", async () => {
    const dir = await registry(["0024_drop.sql"], ["0024_drop.sql"]);
    expect(await trackAppFolderMirror(dir, "/x/data.db", [], [], true, ledger("0024_drop"))).toEqual([]);
    expect(await ls(dir)).toEqual(["0024_drop.sql"]);
  });

  it("registry migrations that never came from the app folder are untouched", async () => {
    const dir = await registry(["0023_owner.sql"]);
    expect(await trackAppFolderMirror(dir, "/x/data.db", [], [], true, ledger())).toEqual([]);
    expect(await ls(dir)).toEqual(["0023_owner.sql"]);
  });

  it("unreadable ledger: nothing moves", async () => {
    const dir = await registry(["0024_drop.sql"], ["0024_drop.sql"]);
    expect(await trackAppFolderMirror(dir, "/x/data.db", [], [], true, async () => null)).toEqual([]);
    expect(await ls(dir)).toEqual(["0024_drop.sql"]);
  });

  it("without prune (install, pull) nothing moves", async () => {
    const dir = await registry(["0024_drop.sql"], ["0024_drop.sql"]);
    expect(await trackAppFolderMirror(dir, "/x/data.db", [], [], false, ledger())).toEqual([]);
    expect(await ls(dir)).toEqual(["0024_drop.sql"]);
  });
});
