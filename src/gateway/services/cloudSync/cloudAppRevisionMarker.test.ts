import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appRevisionHash, PAPR_APP_CLOUD_REVISION_PATH, writeAppCloudRevisionMarker } from "./cloudAppRevisionMarker.js";
import { revisionFromTree } from "./treeRevision.js";

let app: string;
const marker = () => readFileSync(path.join(app, PAPR_APP_CLOUD_REVISION_PATH), "utf8").trim();
const put = (rel: string, body: string) => {
  mkdirSync(path.dirname(path.join(app, rel)), { recursive: true });
  writeFileSync(path.join(app, rel), body);
};
const rev = () => {
  writeAppCloudRevisionMarker(app);
  return marker();
};
beforeEach(() => {
  app = mkdtempSync(path.join(tmpdir(), "rev-"));
  put("index.html", "<html></html>");
  put("style.css", "a{}");
  put("dist/app.js", "console.info(1)");
});
afterEach(() => rmSync(app, { recursive: true, force: true }));

describe("writeAppCloudRevisionMarker (content of served files)", () => {
  it("equals the host's value for the same files (git blob ids)", () => {
    const blob = (c: string) =>
      createHash("sha1").update(`blob ${Buffer.byteLength(c)}\0`).update(c).digest("hex");
    expect(rev()).toBe(
      revisionFromTree([
        { path: "index.html", sha: blob("<html></html>") },
        { path: "style.css", sha: blob("a{}") },
        { path: "dist/app.js", sha: blob("console.info(1)") },
      ]),
    );
  });

  it("moves on a CSS-only change (the stale-CSS bug)", () => {
    const before = rev();
    put("style.css", "a{color:red}");
    expect(rev()).not.toBe(before);
  });

  it("moves when a card, a backend handler or requirements.json changes", () => {
    for (const [file, a, b] of [
      ["dist/cards/library.html", "<p>old</p>", "<p>new</p>"],
      ["backend/bundle.json", '{"h":"a"}', '{"h":"b"}'],
      ["requirements.json", '{"r":1}', '{"r":2}'],
    ] as const) {
      put(file, a);
      const before = rev();
      put(file, b);
      expect(rev(), file).not.toBe(before);
    }
  });

  it("does not move on jobs-only, database-only or bookkeeping changes", () => {
    const before = rev();
    put("jobs/sync/main.py", "print(1)");
    put("databases/x/migrations/0001_init.sql", "create table t(a);");
    put("data/cache.json", "{}");
    put("__papr__/app-meta.json", '{"updatedAt":"now"}');
    put("node_modules/x/index.js", "x");
    expect(rev()).toBe(before);
  });

  it("is stable when nothing changed and ignores its own marker file", () => {
    const a = rev();
    expect(rev()).toBe(a);
  });

  it("returns null without index.html", () => {
    rmSync(path.join(app, "index.html"));
    expect(appRevisionHash(app)).toBeNull();
  });
});
