/**
 * code_search for agents outside Papr Work: the local MCP tool and POST /api/code-search return the on-device
 * papr-embed-code + Jev search over repos/folders the user allowed; a path that is not allowed comes back as a note.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { codeSearch, codeSearchText } from "../../src/core/tools/codeEmbed/codeSearchApi.js";
import { codeSearchSchema, CODE_SEARCH_DESCRIPTION, registerLocalCodeSearch } from "../../src/gateway/services/mcp/localCodeSearch.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(path.join(tmpdir(), "csmcp-")); dirs.push(d); return d; };

describe("codeSearch", () => {
  test.each(["warming", "timeout", "unavailable"] as const)("reports %s instead of retrying grep or claiming no index", async (pending) => {
    const repo = await import("../../src/core/tools/codeEmbed/repoGrep.js");
    const rt = await import("../../src/core/tools/codeEmbed/runtime.js");
    const lookup = vi.spyOn(repo, "repoHitsForGrep").mockResolvedValue({ tier: "local", backend: "fake", hits: [], pending });
    const fallback = vi.spyOn(rt, "deviceHitsForGrep");
    try {
      const r = await codeSearch({ path: tmp(), query: "find retry handler" });
      expect(lookup.mock.calls[0]?.[5]).toBe(true);
      expect(fallback).not.toHaveBeenCalled();
      expect(r.note).toMatch(({ warming: /warming/, timeout: /timed out/, unavailable: /not ready/ })[pending]);
    } finally {
      fallback.mockRestore();
      lookup.mockRestore();
    }
  });
  test.each(["off", "cloud"] as const)("an allowed repo reports unavailable after warm-up switches to %s", async (tier) => {
    const repo = await import("../../src/core/tools/codeEmbed/repoGrep.js");
    const rt = await import("../../src/core/tools/codeEmbed/runtime.js");
    const root = tmp();
    mkdirSync(path.join(root, ".git"));
    const runtime = new rt.CodeEmbedRuntime({ dataDir: tmp(), tierOverride: tier, cloudAvailable: tier === "cloud", cloud: async () => null });
    const running = vi.spyOn(rt, "runningCodeEmbedRuntime").mockResolvedValue(runtime);
    const fallback = vi.spyOn(rt, "deviceHitsForGrep");
    const search = vi.spyOn(runtime, "search");
    try {
      expect(runtime.setRepoConsent(root, true)?.allowed).toBe(true);
      const result = await codeSearch({ path: root, query: "find retry handler" });
      expect(result.files).toEqual([]);
      expect(result.note).toMatch(/local search is not ready/i);
      expect(fallback).not.toHaveBeenCalled();
      expect((await repo.repoHitsForGrep(root, "find retry handler")).pending).toBeUndefined();
      expect(runtime.setRepoConsent(root, false)?.allowed).toBe(false);
      expect((await repo.repoHitsForGrep(root, "find retry handler", 2000, undefined, undefined, true)).pending).toBeUndefined();
      expect(search).not.toHaveBeenCalled();
    } finally {
      search.mockRestore();
      fallback.mockRestore();
      running.mockRestore();
      await runtime.close();
    }
  });
  test("short query and unknown paths give a note, never throw", async () => {
    expect((await codeSearch({ path: tmp(), query: "ab" })).note).toMatch(/too short/);
    const r = await codeSearch({ path: path.join(tmp(), "nope"), query: "where is the retry logic" });
    expect(r.files).toEqual([]);
    expect(r.note).toBeTruthy();
  });
  test("text: ranked files with Jev, passages, note", () => {
    const t = codeSearchText({ source: "papr-embed-code + Jev (Neural Engine)", files: [{ path: "a.py", lines: "1-9", score: 0.61234, jev: 0.93 }] });
    expect(t).toContain("=== papr-embed-code + Jev (Neural Engine) ===");
    expect(t).toContain("a.py:1-9  (Jev 0.93, 0.612)");
    expect(codeSearchText({ source: "none", files: [], note: "not indexed" })).toBe("not indexed");
    expect(codeSearchText({ source: "none", files: [] })).toBe("No results.");
  });
});

describe("tool", () => {
  test("schema: path + query required, limit 1..20", () => {
    expect(codeSearchSchema.safeParse({ path: "/x", query: "where" }).success).toBe(true);
    expect(codeSearchSchema.safeParse({ path: "/x", query: "ab" }).success).toBe(false);
    expect(codeSearchSchema.safeParse({ query: "where is it" }).success).toBe(false);
    expect(codeSearchSchema.safeParse({ path: "/x", query: "where is it", limit: 21 }).success).toBe(false);
    expect(CODE_SEARCH_DESCRIPTION).toMatch(/Jev/);
  });
  test("registers code_search (read-only) and returns text + structured content", async () => {
    const tools: Record<string, { cfg: any; cb: (a: unknown) => Promise<any> }> = {};
    const server = { registerTool: (n: string, cfg: any, cb: any) => { tools[n] = { cfg, cb }; } } as any;
    registerLocalCodeSearch(server, async () => ({ source: "papr-embed-code + Jev (on device)", files: [{ path: "s/a.ts", lines: "3-40", score: 0.7, jev: 0.88 }] }));
    expect(Object.keys(tools)).toEqual(["code_search"]);
    expect(tools.code_search!.cfg.annotations.readOnlyHint).toBe(true);
    const out = await tools.code_search!.cb({ path: "/repo", query: "where do retries happen" });
    expect(out.content[0].text).toContain("s/a.ts:3-40  (Jev 0.88, 0.700)");
    expect(out.structuredContent.files).toHaveLength(1);
  });
});
