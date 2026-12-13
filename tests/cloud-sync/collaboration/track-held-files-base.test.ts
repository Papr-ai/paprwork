/**
 * A pull that keeps some files local must not pin the whole copy to the old
 * base (GrowthZone report, Dec 11): 386 of 394 files were updated to the
 * publisher's latest, the copy's base stayed at the old commit, and Publish
 * refused because every pulled file "overlapped" changes it already had.
 *
 * Now: the base moves to the latest commit, held files remember the commit
 * they're still based on, and Publish merges only those against their own base.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  mergeHeldWritesOntoBase,
  nextHeldFiles,
  previewMergeConflicts,
  readHeldBaseContents,
} from "../../../src/gateway/services/cloudSync/threeWayMerge.js";

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).toString().trim();
}

function commit(dir: string, files: Record<string, string>, msg: string): string {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", msg);
  return git(dir, "rev-parse", "HEAD");
}

/** Publisher repo: c0 (copy installed here), c1 (publisher's later changes). */
function publisherRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "held-"));
  tmp.push(dir);
  git(dir, "init", "-q", "-b", "main");
  const c0 = commit(
    dir,
    {
      "framework.css": "a {}\nb {}\nc {}\n",
      "about.md": "one\ntwo\nthree\n",
      "jobs/j1/code/metrics.py": "x = 1\ny = 2\nz = 3\n",
    },
    "c0",
  );
  const c1 = commit(
    dir,
    {
      "framework.css": "a { color: red }\nb {}\nc {}\n", // publisher changed line 1
      "about.md": "ONE\ntwo\nthree\n", // publisher changed line 1
      "jobs/j1/code/metrics.py": "x = 10\ny = 2\nz = 3\n", // publisher changed line 1
    },
    "c1",
  );
  return { dir, c0, c1 };
}

describe("held files keep their own base; the copy moves on", () => {
  it("Adam's case: everything pulled, one job file held → Publish of a new edit has no false overlaps", async () => {
    const { dir, c0, c1 } = publisherRepo();
    // The pull wrote c1's framework.css + about.md; metrics.py was held at c0.
    const held = nextHeldFiles(undefined, {
      touched: ["framework.css", "about.md", "jobs/j1/code/metrics.py"],
      kept: ["jobs/j1/code/metrics.py"],
      baseSha: c0,
    });
    expect(held).toEqual({ "jobs/j1/code/metrics.py": c0 });

    // Collaborator's new edit on top of the pulled framework.css, on the line
    // next to the publisher's change (Adam: .ww-col ul padding, next to the
    // publisher's own rule edits).
    const localFramework = "a { color: red }\nb { padding-left: 0 }\nc {}\n";

    // Old behaviour: base pinned at c0, branch from c0 with the pulled files
    // → GitHub's merge sees overlaps on files that were already up to date.
    git(dir, "checkout", "-q", "-b", "old-way", c0);
    commit(dir, { "framework.css": localFramework, "about.md": "ONE\ntwo\nthree\n" }, "old");
    expect(await previewMergeConflicts(dir, "main", "HEAD")).toEqual(["framework.css"]);

    // New behaviour: base = c1, only the real edit is sent, no overlap.
    git(dir, "checkout", "-q", "-b", "new-way", c1);
    const writes = new Map([["framework.css", localFramework]]);
    const r = await mergeHeldWritesOntoBase(dir, c1, writes, new Map(Object.entries(held)));
    expect(r).toEqual({ conflicts: [], merged: [] }); // framework.css isn't held
    commit(dir, Object.fromEntries(writes), "new");
    expect(await previewMergeConflicts(dir, "main", "HEAD")).toEqual([]);
  });

  it("a held file edited in different lines merges onto the latest instead of undoing it", async () => {
    const { dir, c0, c1 } = publisherRepo();
    const writes = new Map([["jobs/j1/code/metrics.py", "x = 1\ny = 2\nz = 30\n"]]); // edit line 3, based on c0
    const r = await mergeHeldWritesOntoBase(dir, c1, writes, new Map([["jobs/j1/code/metrics.py", c0]]));
    expect(r.conflicts).toEqual([]);
    expect(r.merged).toEqual(["jobs/j1/code/metrics.py"]);
    // Publisher's line 1 survives, the collaborator's line 3 is added.
    expect(writes.get("jobs/j1/code/metrics.py")).toBe("x = 10\ny = 2\nz = 30\n");
  });

  it("a held file with a real overlap is still refused", async () => {
    const { dir, c0, c1 } = publisherRepo();
    const writes = new Map([["about.md", "One!\ntwo\nthree\n"]]); // same line the publisher changed
    const r = await mergeHeldWritesOntoBase(dir, c1, writes, new Map([["about.md", c0]]));
    expect(r.conflicts).toEqual(["about.md"]);
    expect(writes.get("about.md")).toBe("One!\ntwo\nthree\n"); // untouched
  });

  it("the next pull merges a held file against the commit it came from", async () => {
    const { dir, c0 } = publisherRepo();
    const out = await readHeldBaseContents(dir, new Map([["about.md", { repoPath: "about.md", sha: c0 }]]));
    expect(out.get("about.md")).toBe("one\ntwo\nthree\n");
  });
});

describe("nextHeldFiles", () => {
  it("keeps the earliest base for a file held again, clears settled files, leaves untouched holds", () => {
    const prev = { "a.ts": "c0", "b.ts": "c0", "jobs/j/x.py": "c0" };
    const next = nextHeldFiles(prev, { touched: ["a.ts", "b.ts", "c.ts"], kept: ["a.ts", "c.ts"], baseSha: "c1" });
    expect(next).toEqual({
      "a.ts": "c0", // still held: keeps the commit its edit is really based on
      "c.ts": "c1", // newly held against this pull's base
      "jobs/j/x.py": "c0", // not part of this pull: unchanged
    });
  });

  it("a file the user resolved (Keep mine, after a hand merge) is no longer held", () => {
    const prev = { "a.ts": "c0" };
    // syncTrackApp leaves "mine" files out of `kept`.
    expect(nextHeldFiles(prev, { touched: ["a.ts"], kept: [], baseSha: "c1" })).toEqual({});
  });

  it("is empty when nothing is held", () => {
    expect(nextHeldFiles(undefined, { touched: ["a.ts"], kept: [], baseSha: "c1" })).toEqual({});
  });
});
