import { describe, expect, it } from "vitest";
import {
  fileVersionFromBlobSha,
  isRevisionPath,
  revisionFromTree,
  toAppRelativePath,
} from "./treeRevision.js";

const sha = (c: string) => c.repeat(40);
const base = [
  { path: "index.html", sha: sha("a") },
  { path: "base.css", sha: sha("b") },
  { path: "dist/app.js", sha: sha("c") },
  { path: "backend/bundle.json", sha: sha("d") },
  { path: "jobs/j1/main.py", sha: sha("e") },
  { path: "databases/db/migrations/0001_init.sql", sha: sha("f") },
  { path: "data/databases.json", sha: sha("1") },
  { path: "__papr__/app-meta.json", sha: sha("2") },
  { path: ".papr-cloud-revision", sha: sha("3") },
];
const swap = (path: string, next: string) =>
  base.map((e) => (e.path === path ? { ...e, sha: sha(next) } : e));

describe("revisionFromTree", () => {
  it("moves on a CSS-only change (the stale-CSS bug)", () => {
    expect(revisionFromTree(swap("base.css", "9"))).not.toBe(revisionFromTree(base));
  });

  it("moves on index.html, dist and backend changes", () => {
    for (const p of ["index.html", "dist/app.js", "backend/bundle.json"]) {
      expect(revisionFromTree(swap(p, "9"))).not.toBe(revisionFromTree(base));
    }
  });

  it("does not move on jobs/, databases/, data/, __papr__/ or marker-only changes", () => {
    for (const p of [
      "jobs/j1/main.py",
      "databases/db/migrations/0001_init.sql",
      "data/databases.json",
      "__papr__/app-meta.json",
      ".papr-cloud-revision",
    ]) {
      expect(revisionFromTree(swap(p, "9"))).toBe(revisionFromTree(base));
    }
  });

  it("is order independent and moves when a served file is added or removed", () => {
    expect(revisionFromTree([...base].reverse())).toBe(revisionFromTree(base));
    expect(revisionFromTree([...base, { path: "x.css", sha: sha("7") }])).not.toBe(revisionFromTree(base));
    expect(revisionFromTree(base.filter((e) => e.path !== "base.css"))).not.toBe(revisionFromTree(base));
  });

  it("is a 16-char hex string", () => {
    expect(revisionFromTree(base)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("helpers", () => {
  it("isRevisionPath", () => {
    expect(isRevisionPath("pages/a.css")).toBe(true);
    expect(isRevisionPath("./jobs/x")).toBe(false);
    expect(isRevisionPath("jobsite.css")).toBe(true);
  });
  it("toAppRelativePath", () => {
    expect(toAppRelativePath("apps/x/base.css", "apps/x")).toBe("base.css");
    expect(toAppRelativePath("apps/y/base.css", "apps/x")).toBeNull();
    expect(toAppRelativePath("base.css", ".")).toBe("base.css");
  });
  it("fileVersionFromBlobSha", () => {
    expect(fileVersionFromBlobSha("ABCDEF0123456789")).toBe("abcdef012345");
  });
});

describe("cross-repo vector", () => {
  it("matches memory's cloud_app_merge_rebuild.revision_from_tree", async () => {
    const { revisionFromTree } = await import("./treeRevision.js");
    expect(
      revisionFromTree([
        { path: "index.html", sha: "1".repeat(40) },
        { path: "style.css", sha: "2".repeat(40) },
        { path: "backend/bundle.json", sha: "6".repeat(40) },
        { path: "jobs/a.py", sha: "3".repeat(40) },
        { path: ".gitignore", sha: "4".repeat(40) },
        { path: "README.md", sha: "7".repeat(40) },
      ]),
    ).toBe("c985fe3bd8988134");
  });
});
