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

import { isMigrationSqlRepoPath, keepMigrationOnWeb, planLocalDeletes } from "../../../src/gateway/services/syncV3/syncDeletes.js";
import {
  appliedSet,
  foreignMigrations,
  ledgerForFolder,
  migrationBelongs,
  migrationCopyFilter,
} from "../../../src/gateway/services/jobs/migrationOwnership.js";
import { isSchemaSnapshotRepoPath } from "../../../src/gateway/services/syncV3/pullAppCodeFromRepo.js";
import { sameExceptGeneratedAt } from "../../../src/gateway/services/cloudSync/contributeChangeSet.js";
import { appendStaticAssetCacheBusters } from "../../../src/gateway/utils/miniAppBuild.js";

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("publish keeps applied migration history on the web", () => {
  it("a migration file gone locally is not deleted when the ledger is unknown", async () => {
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

  it("deletes a migration the database never ran, keeps ones it ran", async () => {
    const paprDir = fs.mkdtempSync(path.join(os.tmpdir(), "deletes-"));
    tmp.push(paprDir);
    fs.mkdirSync(path.join(paprDir, "apps", "a1"), { recursive: true });
    const ran = "databases/prep/migrations/0011_20261116001605_prep_tables.sql";
    const foreign = "databases/prep/migrations/0007_gate_outstanding.sql";
    const plan = await planLocalDeletes({
      paprDir,
      appId: "a1",
      wouldWalk: () => true,
      present: new Set(),
      roots: new Set(["databases/prep/migrations/"]),
      cachedOids: { [ran]: "o1", [foreign]: "o2" },
      manifest: { files: new Map([[ran, "o1"], [foreign, "o2"]]), approvedDeletes: new Set() } as never,
      appliedBySlug: new Map([["prep", appliedSet(["0001_baseline", "0011_20261116001605_prep_tables"])]]),
      cloudConfirmsNeverRan: async () => true,
    });
    expect(plan.deletes.map((d) => d.path)).toEqual([foreign]);
  });

  it("cloud ledger is a second opinion: delete only when it confirms never-ran", async () => {
    const paprDir = fs.mkdtempSync(path.join(os.tmpdir(), "deletes-"));
    tmp.push(paprDir);
    fs.mkdirSync(path.join(paprDir, "apps", "a1"), { recursive: true });
    const a = "databases/prep/migrations/0007_gate_outstanding.sql";
    const b = "databases/prep/migrations/0008_onsite.sql";
    const run = (confirm?: (s: string, f: string) => Promise<boolean>) =>
      planLocalDeletes({
        paprDir,
        appId: "a1",
        wouldWalk: () => true,
        present: new Set(),
        roots: new Set(["databases/prep/migrations/"]),
        cachedOids: { [a]: "o1", [b]: "o2" },
        manifest: { files: new Map([[a, "o1"], [b, "o2"]]), approvedDeletes: new Set() } as never,
        appliedBySlug: new Map([["prep", appliedSet(["0011_20261116001605_prep_tables"])]]),
        ...(confirm ? { cloudConfirmsNeverRan: confirm } : {}),
      });
    // cloud ran 0008 (local ledger behind): only 0007 goes
    const p1 = await run(async (_s, f) => f !== "0008_onsite.sql");
    expect(p1.deletes.map((d) => d.path)).toEqual([a]);
    // cloud unreachable: keep both
    const p2 = await run(async () => { throw new Error("offline"); });
    expect(p2.deletes).toEqual([]);
  });

  it("keepMigrationOnWeb: applied or unknown → keep", () => {
    const m = new Map([["prep", appliedSet(["0011_x"])]]);
    expect(keepMigrationOnWeb("databases/prep/migrations/0011_x.sql", m)).toBe(true);
    expect(keepMigrationOnWeb("databases/prep/migrations/0002_y.sql", m)).toBe(false);
    expect(keepMigrationOnWeb("databases/other/migrations/0002_y.sql", m)).toBe(true);
    expect(keepMigrationOnWeb("pages/a.ts", m)).toBe(false);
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

describe("a migrations folder holds only its own database's migrations", () => {
  const applied = appliedSet(["0001_baseline", "0011_20261116001605_prep_tables"]);
  it("never-run files older than the database's latest are foreign", () => {
    const files = ["0001_baseline.sql", "0001_init.sql", "0007_gate_outstanding.sql", "0011_20261116001605_prep_tables.sql", "snapshot.json"];
    expect(foreignMigrations(files, applied)).toEqual(["0001_init.sql", "0007_gate_outstanding.sql"]);
  });
  it("files newer than everything applied belong (written, not run yet)", () => {
    expect(migrationBelongs("0012_20261209000000_new.sql", applied)).toBe(true);
  });
  it("a teammate's stamped migration older than the head still belongs", () => {
    expect(migrationBelongs("0010_20261120000000_parallel.sql", applied)).toBe(true);
  });
  it("non-numbered ledger ids don't become the head", () => {
    const odd = appliedSet(["init", "0003_x"]);
    expect(migrationBelongs("0002_y.sql", odd)).toBe(false);
    expect(migrationBelongs("0004_y.sql", odd)).toBe(true);
    expect(migrationBelongs("0001_a.sql", appliedSet(["init", "seed"]))).toBe(true);
    expect(migrationBelongs("cleanup.sql", applied)).toBe(true);
  });
  it("unknown or empty ledger: no judgement", () => {
    expect(migrationBelongs("0001_init.sql", null)).toBe(true);
    expect(migrationBelongs("0001_init.sql", appliedSet([]))).toBe(true);
  });
  it("a ledger naming none of the folder's files is not trusted", () => {
    expect(ledgerForFolder(appliedSet(["1", "2"]), ["0001_init.sql", "0002_x.sql"])).toBeNull();
    expect(ledgerForFolder(applied, ["0001_baseline.sql", "0007_gate_outstanding.sql"])).toBe(applied);
  });
  it("copy filter skips only foreign .sql", () => {
    const f = migrationCopyFilter(applied);
    expect(f("/x/migrations")).toBe(true);
    expect(f("/x/migrations/snapshot.json")).toBe(true);
    expect(f("/x/migrations/0007_gate_outstanding.sql")).toBe(false);
    expect(f("/x/migrations/0011_20261116001605_prep_tables.sql")).toBe(true);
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
