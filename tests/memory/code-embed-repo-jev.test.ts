/**
 * Repo greps get the same Jev rerank as Papr app greps (papr-code-search v2.1 outside the Papr Work folder),
 * data files never reach the visible block, and a grep in a folder that does not exist yet asks about nothing.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, describe, expect, test } from "vitest";
import { isDataFile, shownHits } from "../../src/core/tools/codeEmbed/hitFilter.js";
import { jevRerankRepoHits, rerankPool } from "../../src/core/tools/codeEmbed/repoJev.js";
import { repoHitsForGrep } from "../../src/core/tools/codeEmbed/repoGrep.js";
import { deviceHitsBlock } from "../../src/core/tools/bash.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function repo(files: Record<string, string>): string {
  const d = mkdtempSync(path.join(tmpdir(), "repojev-"));
  dirs.push(d);
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(d, p)), { recursive: true });
    writeFileSync(path.join(d, p), t);
  }
  return d;
}

const hit = (p: string, score: number, l0 = 1, l1 = 3) => ({ path: p, score, lineStart: l0, lineEnd: l1 });

describe("data files", () => {
  test.each([
    "mteb_results/papr-3/7c05/model_meta.json",
    "training/data_v2/candidates/decon/decon_candidates_report.json",
    "scripts/stage_b/b20_bands/swe_version/doc_era_groups.json".replace("swe_version", "data"),
    "eval/run1/results.jsonl",
    "x/metrics.csv",
  ])("data: %s", (p) => expect(isDataFile(p)).toBe(true));
  test.each(["package.json", "tsconfig.json", "src/schema/memory.json", "services/a.py", "docs/guide.md"])(
    "kept: %s", (p) => expect(isDataFile(p)).toBe(false),
  );
  test("never shown, and low-Jev hits are hidden", () => {
    const shown = shownHits([
      { ...hit("services/a.py", 0.7), jev: 0.9 },
      { ...hit("mteb_results/x/model_meta.json", 0.8) },
      { ...hit("services/b.py", 0.7), jev: 0.05 },
    ]);
    expect(shown.map((h) => h.path)).toEqual(["services/a.py"]);
  });
});

describe("rerank pool", () => {
  test("one chunk per file (best), data/build dropped, cosine order", () => {
    const pool = rerankPool([hit("a.py", 0.5, 1, 2), hit("a.py", 0.6, 10, 20), hit("dist/x.js", 0.9), hit("r/results.json", 0.9), hit("b.py", 0.55)]);
    expect(pool.map((h) => [h.path, h.lineStart])).toEqual([["a.py", 10], ["b.py", 1]]);
  });
});

describe("jevRerankRepoHits", () => {
  test("Jev order wins and reads the matching chunk only", async () => {
    const root = repo({ "a.py": "def unrelated():\n  pass\n", "groq.py": "x\ndef _extract_with_groq():\n  return {}\n" });
    let seen: Record<string, unknown> = {};
    const out = await jevRerankRepoHits(root, [hit("a.py", 0.8), hit("groq.py", 0.6, 2, 3)], {
      query: "groq metadata fallback", command: "grep -rn groq .",
      call: async ({ state }) => {
        seen = state;
        return { answers: { c0: { noul: 0.1 }, c1: { noul: 0.95 } } };
      },
    });
    expect(out?.map((h) => [h.path, h.jev])).toEqual([["groq.py", 0.95], ["a.py", 0.1]]);
    expect(String((seen.candidates as Record<string, string>).c1)).toContain("def _extract_with_groq");
    expect(String((seen.candidates as Record<string, string>).c1)).not.toMatch(/^groq\.py\nx\n/);
  });

  test("null (cosine order kept) when Jev fails or answers badly", async () => {
    const root = repo({ "a.py": "a", "b.py": "b" });
    const hits = [hit("a.py", 0.8), hit("b.py", 0.6)];
    expect(await jevRerankRepoHits(root, hits, { query: "q", command: "grep q", call: async () => { throw new Error("offline"); } })).toBeNull();
    expect(await jevRerankRepoHits(root, hits, { query: "q", command: "grep q", call: async () => ({ answers: {} }) })).toBeNull();
    expect(await jevRerankRepoHits(root, [hit("a.py", 0.8)], { query: "q", command: "grep q" })).toBeNull();
  });
});

describe("block", () => {
  test("says Jev and shows its probability when reranked", () => {
    const b = deviceHitsBlock({ tier: "local", backend: "CoreMLEmbedder", reranked: true, hits: [{ ...hit("s/a.py", 0.61), jev: 0.93 }] });
    expect(b).toContain("papr-embed-code + Jev, Neural Engine");
    expect(b).toContain("s/a.py:1-3  (Jev 0.93, 0.610)");
  });
  test("unchanged without Jev", () => {
    expect(deviceHitsBlock({ tier: "local", backend: "x", hits: [hit("a.py", 0.5)] })).toContain("a.py:1-3  (0.500)");
  });
});

describe("grep target that does not exist yet", () => {
  test("no hits and no consent ask for a parent repo", async () => {
    const r = await repoHitsForGrep(path.join(tmpdir(), "does-not-exist-yet-" + Date.now(), "src"), "q");
    expect(r.hits).toEqual([]);
    expect(r.askRepo).toBeUndefined();
  });
});

import { isExactLookupHit } from "../../src/core/tools/codeEmbed/hitFilter.js";
import { gitListFiles, MAX_REPO_JSON_BYTES } from "../../src/core/tools/codeEmbed/repos.js";

describe("exact lookup hit -> no semantic block", () => {
  const out = "src/a.ts:12: export const MAX_FILE_BYTES = 1\n";
  test.each(["MAX_FILE_BYTES", "handleLogin", "codeEmbed.repoGrep", "\"Groq returned empty — falling\""])("exact: %s", (p) =>
    expect(isExactLookupHit(p, out)).toBe(true));
  test.each(["login|auth", "llama-3.3.*", "foo", "def \\w+"])("exploring: %s", (p) => expect(isExactLookupHit(p, out)).toBe(false));
  test("no grep output -> keep the block", () => expect(isExactLookupHit("handleLogin", "")).toBe(false));
});

describe("repo index skips data", () => {
  test("data paths and big JSON never indexed; config JSON and code kept", () => {
    const root = repo({
      "src/a.ts": "export const a = 1\n",
      "package.json": "{}",
      "mteb_results/x/model_meta.json": "{}",
      "training/data_v2/c.json": "{}",
      "big.json": "x".repeat(MAX_REPO_JSON_BYTES + 1),
    });
    const files = gitListFiles(root, () => ["src/a.ts", "package.json", "mteb_results/x/model_meta.json", "training/data_v2/c.json", "big.json"].join("\0"));
    expect(files.map((f) => f.rel).sort()).toEqual(["package.json", "src/a.ts"]);
  });
});
