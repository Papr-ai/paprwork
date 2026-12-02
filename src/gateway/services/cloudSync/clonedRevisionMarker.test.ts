import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readClonedRevisionMarker } from "../CloudAppTrackSyncService.js";
import { publishedAppRevisionsMatch } from "../appRuntime/publishedAppRevision.js";

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "cloned-rev-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("readClonedRevisionMarker", () => {
  it("returns the pulled commit's revision, which matches what the web then serves", async () => {
    await fs.writeFile(path.join(dir, ".papr-cloud-revision"), "4C0EE6F213BB29C9\n");
    const stored = await readClonedRevisionMarker(dir);
    expect(stored).toBe("4c0ee6f213bb29c9");
    expect(publishedAppRevisionsMatch(stored, "4c0ee6f213bb29c9")).toBe(true);
  });

  it("no marker or placeholder: null, so the caller falls back to the live read", async () => {
    expect(await readClonedRevisionMarker(dir)).toBeNull();
    await fs.writeFile(path.join(dir, ".papr-cloud-revision"), "0\n");
    expect(await readClonedRevisionMarker(dir)).toBeNull();
  });
});
