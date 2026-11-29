/**
 * The visible "=== Semantic code search ===" block only shows hits that add something (issue #1161): a score floor,
 * no build output, nothing grep already matched, and no block for a grep of one file. The ranking still sees all hits.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DEFAULT_MIN_SCORE, grepMatchedFiles, isBuildOutput, isSingleFileGrep, minScore, shownHits,
} from "../../src/core/tools/codeEmbed/hitFilter.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("build output", () => {
  test.each([
    "ui/dist-demo/assets/react-vendor-B_3v7CHX.js",
    "dist/gateway/index.js",
    "packages/app/build/static/main.js",
    ".next/server/page.js",
    "public/vendor/jquery.min.js",
    "src/x.js.map",
    "web/assets/index-a1B2c3D4.css",
  ])("hidden: %s", (p) => expect(isBuildOutput(p)).toBe(true));

  test.each([
    "src/core/tools/bash.ts",
    "scripts/build-coreml-helper.mjs",
    "src/assets/logo.ts",
    "tests/fixtures/fake-embed-child.mjs",
    "docs/distribution.md",
  ])("kept: %s", (p) => expect(isBuildOutput(p)).toBe(false));
});

describe("files grep already matched", () => {
  test("grep -rn / -n / -l / -A context output", () => {
    const out = [
      "src/core/tools/bash.ts:1181:        const block = deviceHitsBlock(dev);",
      "./tests/memory/code-embed-runtime.test.ts:288:    const b = deviceHitsBlock(",
      "src/core/tools/filesystem.ts-534-    // Semantic hits run alongside",
      "src/core/tools/filesystem.ts:536:      .then((m) => m.semanticHitsForSearch(",
      "package.json",
      "--",
    ].join("\n");
    expect(grepMatchedFiles(out).sort()).toEqual(["src/core/tools/bash.ts", "src/core/tools/filesystem.ts", "tests/memory/code-embed-runtime.test.ts"]);
  });

  test("absolute grep paths match relative hit paths", () => {
    const hits = [{ path: "src/core/tools/bash.ts", score: 0.7 }, { path: "src/core/tools/codeEmbed/runtime.ts", score: 0.6 }];
    const shown = shownHits(hits, { grepStdout: "/Users/u/repo/src/core/tools/bash.ts:12:x" });
    expect(shown.map((h) => h.path)).toEqual(["src/core/tools/codeEmbed/runtime.ts"]);
  });
});

describe("score floor", () => {
  test("default 0.45; env override; bad values fall back", () => {
    expect(minScore({} as NodeJS.ProcessEnv)).toBe(DEFAULT_MIN_SCORE);
    expect(minScore({ PAPR_CODE_EMBED_MIN_SCORE: "0.3" } as NodeJS.ProcessEnv)).toBe(0.3);
    expect(minScore({ PAPR_CODE_EMBED_MIN_SCORE: "nope" } as NodeJS.ProcessEnv)).toBe(DEFAULT_MIN_SCORE);
    expect(minScore({ PAPR_CODE_EMBED_MIN_SCORE: "5" } as NodeJS.ProcessEnv)).toBe(DEFAULT_MIN_SCORE);
  });

  test("the Nov 29 package.json grep: weak, unrelated hits are all dropped", () => {
    // Real hits shown for `grep -n '"test' package.json` (scores from the session).
    const hits = [
      { path: "tests/memory/sleep-wiki-evidence-contract.test.ts", score: 0.523 },
      { path: "tests/chat/papr-markdown.test.ts", score: 0.496 },
      { path: "ui/dist-demo/assets/react-vendor-B_3v7CHX.js", score: 0.486 },
      { path: "tests/apps/mini-app-css-coverage.test.ts", score: 0.478 },
      { path: "src/gateway/services/wikiGraphHelpers.ts", score: 0.403 },
    ];
    const shown = shownHits(hits);
    expect(shown.map((h) => h.path)).not.toContain("ui/dist-demo/assets/react-vendor-B_3v7CHX.js");
    expect(shown.map((h) => h.path)).not.toContain("src/gateway/services/wikiGraphHelpers.ts");
  });

  test("a real miss still shows: grep found nothing and the right file scores well", () => {
    const hits = [{ path: "tests/fixtures/fake-embed-child.mjs", score: 0.47 }, { path: "src/x.ts", score: 0.41 }];
    expect(shownHits(hits, { grepStdout: "" }).map((h) => h.path)).toEqual(["tests/fixtures/fake-embed-child.mjs"]);
  });
});

describe("single-file greps", () => {
  test("a grep of one existing file gets no block; folders, globs and missing paths do", () => {
    const d = mkdtempSync(path.join(tmpdir(), "hitf-"));
    dirs.push(d);
    mkdirSync(path.join(d, "src"));
    writeFileSync(path.join(d, "package.json"), "{}");
    expect(isSingleFileGrep(path.join(d, "package.json"))).toBe(true);
    expect(isSingleFileGrep(`"${path.join(d, "package.json")}" | head`)).toBe(true);
    expect(isSingleFileGrep("package.json", d)).toBe(true);
    expect(isSingleFileGrep("src/", d)).toBe(false);
    expect(isSingleFileGrep("src/*.ts", d)).toBe(false);
    expect(isSingleFileGrep("missing.ts", d)).toBe(false);
  });
});
