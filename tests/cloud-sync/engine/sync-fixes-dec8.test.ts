/**
 * Dec 8 sync fixes:
 *  - publish never deletes applied migration .sql files from the web
 *  - a pulled migrations/snapshot.json is generated, never a conflict
 *  - published index.html versions every linked static asset
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { isMigrationSqlRepoPath, planLocalDeletes } from "../../../src/gateway/services/syncV3/syncDeletes.js";
import { isSchemaSnapshotRepoPath } from "../../../src/gateway/services/syncV3/pullAppCodeFromRepo.js";
import { sameExceptGeneratedAt } from "../../../src/gateway/services/cloudSync/contributeChangeSet.js";
import { appendStaticAssetCacheBusters } from "../../../src/gateway/utils/miniAppBuild.js";

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("publish keeps applied migration history on the web", () => {
  it("a migration file gone locally is not deleted from the web", async () => {
    const paprDir = fs.mkdtempSync(path.join(os.tmpdir(), "deletes-"));
    tmp.push(paprDir);
    fs.mkdirSync(path.join(paprDir, "apps", "a1"), { recursive: true });
    const mig = "databases/prep/migrations/0007_gate_outstanding.sql";
    const code = "pages/old.ts";
    const plan = await planLocalDeletes({
      paprDir,
      appId: "a1",
      wouldWalk: () => true,
      present: new Set(),
      roots: new Set(["app", "databases/prep/migrations/"]),
      cachedOids: { [mig]: "o1", [code]: "o2" },
      manifest: { files: new Map([[mig, "o1"], [code, "o2"]]), approvedDeletes: new Set() } as never,
    });
    expect(plan.deletes.map((d) => d.path)).toEqual([code]);
    expect(plan.webOnly).not.toContain(mig);
  });

  it("recognises migration sql paths only", () => {
    expect(isMigrationSqlRepoPath("databases/x/migrations/0001_init.sql")).toBe(true);
    expect(isMigrationSqlRepoPath("databases/x/migrations/snapshot.json")).toBe(false);
    expect(isMigrationSqlRepoPath("jobs/j/migrations/0001.sql")).toBe(false);
  });
});

describe("pull: snapshot.json is generated", () => {
  it("matches only schema snapshots", () => {
    expect(isSchemaSnapshotRepoPath("databases/gtm-audit-data-room/migrations/snapshot.json")).toBe(true);
    expect(isSchemaSnapshotRepoPath("snapshot.json")).toBe(false);
    expect(isSchemaSnapshotRepoPath("databases/x/migrations/0001.sql")).toBe(false);
  });
  it("timestamp-only differences are the same snapshot", () => {
    const a = JSON.stringify({ schema: ["CREATE TABLE t (a)"], generatedAt: "2026-12-01T00:00:00Z" });
    const b = JSON.stringify({ schema: ["CREATE TABLE t (a)"], generatedAt: "2026-12-08T09:00:00Z" });
    const c = JSON.stringify({ schema: ["CREATE TABLE t (a, b)"], generatedAt: "2026-12-08T09:00:00Z" });
    expect(sameExceptGeneratedAt(a, b)).toBe(true);
    expect(sameExceptGeneratedAt(a, c)).toBe(false);
  });
});

describe("appendStaticAssetCacheBusters", () => {
  const html = [
    '<link rel="stylesheet" href="style.css">',
    '<link rel="stylesheet" href="./rr-brand.css">',
    '<script src="dist/app.js?v=abc"></script>',
    '<link href="https://fonts.googleapis.com/css2?family=DM+Sans" rel="stylesheet">',
    '<img src="data:image/png;base64,xx">',
    '<img src="assets/rr-mark.svg">',
    '<a href="#top">top</a>',
  ].join("\n");
  const out = appendStaticAssetCacheBusters(html, "rev1");
  it("versions plain local css/svg", () => {
    expect(out).toContain('href="style.css?v=rev1"');
    expect(out).toContain('href="./rr-brand.css?v=rev1"');
    expect(out).toContain('src="assets/rr-mark.svg?v=rev1"');
  });
  it("leaves versioned, absolute, data: and anchors alone", () => {
    expect(out).toContain('src="dist/app.js?v=abc"');
    expect(out).toContain("https://fonts.googleapis.com/css2?family=DM+Sans");
    expect(out).toContain('src="data:image/png;base64,xx"');
    expect(out).toContain('href="#top"');
  });
});
