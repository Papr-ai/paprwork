/**
 * Follow-up to #1002: the repo ask / repo hits catch git grep and cd-prefixed searches, and search_files /
 * search_app_files carry on-device semantic hits.
 */
import { describe, expect, test, vi } from "vitest";
import { detectRepoGrepCommand } from "../../src/core/tools/bash.js";
import { queryText } from "../../src/core/tools/codeEmbed/searchHits.js";

describe("repo grep detection", () => {
  test("plain grep / rg still work", () => {
    expect(detectRepoGrepCommand(`grep -rn "buildGraph" src/`)).toEqual({
      pattern: "buildGraph",
      path: "src/",
    });
    expect(
      detectRepoGrepCommand(`rg -n --type ts upload ~/Developer/paprwork/src`),
    ).toEqual({ pattern: "upload", path: "~/Developer/paprwork/src" });
    expect(detectRepoGrepCommand(`grep -rn retry`)).toEqual({
      pattern: "retry",
      path: ".",
    });
  });

  test("cd <dir> && grep resolves against that dir", () => {
    expect(
      detectRepoGrepCommand(
        `cd ~/Developer/paprwork && grep -rn "repoKey" src/core`,
      ),
    ).toEqual({ pattern: "repoKey", path: "~/Developer/paprwork/src/core" });
    expect(
      detectRepoGrepCommand(`cd ~/Developer/memory; rg -n batch_number`),
    ).toEqual({ pattern: "batch_number", path: "~/Developer/memory" });
    expect(
      detectRepoGrepCommand(`cd /abs/repo && cd services && grep -n x .`),
    ).toEqual({ pattern: "x", path: "/abs/repo/services" });
  });

  test("git grep: revisions are not paths, -- separates paths, -C sets the dir", () => {
    expect(
      detectRepoGrepCommand(
        `git grep -n "deviceHitsForGrep" origin/development -- src/core`,
      ),
    ).toEqual({ pattern: "deviceHitsForGrep", path: "src/core" });
    expect(detectRepoGrepCommand(`git grep -n userRequest`)).toEqual({
      pattern: "userRequest",
      path: ".",
    });
    expect(
      detectRepoGrepCommand(
        `git -C ~/Developer/paprwork grep -n -E "a|b" HEAD`,
      ),
    ).toEqual({ pattern: "a|b", path: "~/Developer/paprwork" });
    expect(
      detectRepoGrepCommand(
        `cd ~/Developer/paprwork; git grep -l jevRerank -- 'src/**'`,
      ),
    ).toEqual({ pattern: "jevRerank", path: "~/Developer/paprwork/src/**" });
  });

  test("grep as a filter on another command is not a code search", () => {
    expect(detectRepoGrepCommand(`ps aux | grep node`)).toBeNull();
    expect(detectRepoGrepCommand(`git log --oneline | grep fix`)).toBeNull();
    expect(
      detectRepoGrepCommand(`cd ~/x && git status | grep modified`),
    ).toBeNull();
    expect(detectRepoGrepCommand(`ls -la`)).toBeNull();
  });

  test("a search piped into head is still a search", () => {
    expect(detectRepoGrepCommand(`grep -rn "foo" src | head -20`)).toEqual({
      pattern: "foo",
      path: "src",
    });
  });
});

describe("semantic hits for search_files", () => {
  test("regex search text becomes words", () => {
    expect(queryText("copyAppFiles|cloneAppFiles")).toBe(
      "copyAppFiles cloneAppFiles",
    );
    expect(queryText("lead\\b")).toBe("lead");
    expect(queryText("export (async )?function \\w+Tool")).toBe(
      "export async function Tool",
    );
  });

  test("no running runtime: no hits, no runtime started, nothing thrown", async () => {
    vi.resetModules();
    const rt = await import("../../src/core/tools/codeEmbed/runtime.js");
    const spy = vi.spyOn(rt, "getCodeEmbedRuntime");
    const { semanticHitsForSearch } =
      await import("../../src/core/tools/codeEmbed/searchHits.js");
    expect(
      await semanticHitsForSearch("/tmp/nowhere", "upload retry"),
    ).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  test("too-short or punctuation-only queries skip the model", async () => {
    const { semanticHitsForSearch } =
      await import("../../src/core/tools/codeEmbed/searchHits.js");
    expect(await semanticHitsForSearch("/tmp", "..")).toBeNull();
    expect(await semanticHitsForSearch("/tmp", "\\b|\\b")).toBeNull();
  });

  test("kill switch", async () => {
    process.env.PAPR_CODE_EMBED_SEARCH_TOOLS = "0";
    const { semanticHitsForSearch } =
      await import("../../src/core/tools/codeEmbed/searchHits.js");
    expect(await semanticHitsForSearch("/tmp", "upload retry")).toBeNull();
    delete process.env.PAPR_CODE_EMBED_SEARCH_TOOLS;
  });
});
