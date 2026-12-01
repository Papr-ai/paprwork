import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  readSchemaSnapshot,
  stableGeneratedAt,
  writeSchemaSnapshot,
  type SchemaSnapshot,
} from "../../src/gateway/services/jobs/schemaSnapshot.js";

// Same schema → same snapshot.json bytes on every desktop. A clock stamp made
// two desktops overwrite each other on the web and moved the app forward, which
// sent a Maintainer's database publish to review (seen on dev, app PR #53).
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((r) => fs.rmSync(r, { recursive: true, force: true })));

function snap(generatedAt: string): SchemaSnapshot {
  return {
    formatVersion: 1,
    migrations: [
      { file: "0001_baseline.sql", sha256: "a", rows: [] },
      { file: "0002_20261124070827_init.sql", sha256: "b", rows: [] },
    ],
    schema: ["CREATE TABLE t (id INTEGER)"],
    rowsVersion: 2,
    generatedAt,
  } as SchemaSnapshot;
}

describe("stable snapshot stamp", () => {
  it("derives generatedAt from the newest migration id, not the clock", () => {
    expect(stableGeneratedAt([{ file: "0001_baseline.sql" }, { file: "0002_20261124070827_init.sql" }, { file: "0003_20261123000000_x.sql" }]))
      .toBe("2026-11-24T07:08:27.000Z");
    expect(stableGeneratedAt([{ file: "0001_baseline.sql" }])).toBe("1970-01-01T00:00:00.000Z");
  });

  it("rewrites an old clock-stamped file once to the stable stamp, then leaves it alone", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "snap-stamp-"));
    roots.push(root);
    const stable = "2026-11-24T07:08:27.000Z";
    expect(await writeSchemaSnapshot(root, snap("2026-11-26T05:14:02.439Z"))).toBe(true);
    // Same content, stable stamp: converge once.
    expect(await writeSchemaSnapshot(root, snap(stable))).toBe(true);
    expect((await readSchemaSnapshot(root))?.generatedAt).toBe(stable);
    // Then a no-op, from any desktop.
    expect(await writeSchemaSnapshot(root, snap(stable))).toBe(false);
    // A clock-stamped write of the same content never flips it back.
    expect(await writeSchemaSnapshot(root, snap("2026-12-01T00:00:00.000Z"))).toBe(false);
  });
});
