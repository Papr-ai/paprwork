/**
 * The on-device code index wired into the agent's grep: background indexing, Neural Engine/ONNX embedder (faked here),
 * the 2 s budget, cloud tier, edits picked up on the next search, and the merge into the pointer ranking.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, describe, expect, test } from "vitest";
import { deviceHitsBlock, mergeDeviceHits } from "../../src/core/tools/bash.js";
import { CODE_EMBED_DIM, l2normalize, type Embedder } from "../../src/core/tools/codeEmbed/embedder.js";
import { CodeEmbedRuntime } from "../../src/core/tools/codeEmbed/runtime.js";

const WORDS = ["retry", "upload", "render", "invoice", "auth", "token"];
function fakeEmbedder(opts: { slowMs?: number; name?: string } = {}): Embedder {
  const vec = (t: string) => {
    const v = new Float32Array(CODE_EMBED_DIM).fill(0.001);
    WORDS.forEach((w, i) => { if (t.toLowerCase().includes(w)) v[i] = 1; });
    return l2normalize(v);
  };
  const e = {
    model: "papr-embed-code-1-0.6b", dim: CODE_EMBED_DIM,
    embedQuery: async (t: string) => { if (opts.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs)); return vec(t); },
    embedDocuments: async (ts: string[]) => ts.map(vec),
    countTokens: (s: string) => Math.ceil(s.length / 4),
    close: async () => {},
  };
  if (opts.name) Object.defineProperty(e, "constructor", { value: { name: opts.name } });
  return e;
}

const dirs: string[] = [];
const rts: CodeEmbedRuntime[] = [];
afterEach(async () => {
  for (const r of rts.splice(0)) await r.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function project() {
  const base = mkdtempSync(path.join(tmpdir(), "cer-"));
  dirs.push(base);
  const root = path.join(base, "apps", "11111111-2222-3333-4444-555555555555");
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "upload.ts"), "export async function upload(f){ /* retry with backoff */ }\n");
  writeFileSync(path.join(root, "src", "invoice.ts"), "export function renderInvoice(){ return '<div/>' }\n");
  writeFileSync(path.join(root, "src", "auth.ts"), "export function refreshToken(){ /* auth */ }\n");
  return { base, root };
}

function runtime(base: string, o: Partial<ConstructorParameters<typeof CodeEmbedRuntime>[0]> = {}) {
  const rt = new CodeEmbedRuntime({
    dataDir: path.join(base, "data"), cloud: async () => null, cloudAvailable: false,
    installed: () => true, loadEmbedder: async () => fakeEmbedder({ name: "OnnxEmbedder" }),
    loadUpgrade: async () => { await new Promise((r) => setTimeout(r, 100)); return fakeEmbedder({ name: "CoreMLEmbedder" }); },
    tierOverride: "local", canRun: () => true, ...o,
  });
  rts.push(rt);
  return rt;
}

async function settle(rt: CodeEmbedRuntime, root: string) {
  await rt.embedder();
  for (let i = 0; i < 40 && rt.store.pendingBlobs(root).length; i++) await new Promise((r) => setTimeout(r, 50));
}

describe("code embed runtime (agent grep path)", () => {
  test("first search returns [] immediately, starts load + background index; later searches rank on device", async () => {
    const { base, root } = project();
    const rt = runtime(base);
    const t = Date.now();
    expect((await rt.search(root, "retry upload")).hits).toEqual([]);
    expect(Date.now() - t).toBeLessThan(500);
    await settle(rt, root);
    await new Promise((r) => setTimeout(r, 150));
    expect(rt.backend).toBe("CoreMLEmbedder");
    const r = await rt.search(root, "retry upload");
    expect(r.tier).toBe("local");
    expect(r.hits[0]!.path).toBe("src/upload.ts");
    expect(r.hits.map((h) => h.path)).toContain("src/auth.ts");
  });

  test("indexing starts on ONNX while the Neural Engine is still loading, then switches over", async () => {
    const { base, root } = project();
    let release!: () => void;
    const rt = runtime(base, { loadUpgrade: () => new Promise((ok) => { release = () => ok(fakeEmbedder({ name: "CoreMLEmbedder" })); }) });
    await rt.search(root, "x");
    await settle(rt, root);
    expect(rt.backend).toBe("OnnxEmbedder");
    expect(rt.store.pendingBlobs(root)).toHaveLength(0);
    expect((await rt.search(root, "retry upload")).hits[0]!.path).toBe("src/upload.ts");
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(rt.backend).toBe("CoreMLEmbedder");
    expect((await rt.search(root, "retry upload")).hits[0]!.path).toBe("src/upload.ts");
  });

  test("Neural Engine load failure: stays on ONNX", async () => {
    const { base, root } = project();
    const rt = runtime(base, { loadUpgrade: async () => { throw new Error("coreml helper load timeout"); } });
    await rt.search(root, "x");
    await settle(rt, root);
    await new Promise((r) => setTimeout(r, 20));
    expect(rt.backend).toBe("OnnxEmbedder");
    expect((await rt.search(root, "invoice")).hits[0]!.path).toBe("src/invoice.ts");
  });

  test("an edited file is re-embedded and found by its new content", async () => {
    const { base, root } = project();
    const rt = runtime(base);
    await rt.search(root, "x");
    await settle(rt, root);
    writeFileSync(path.join(root, "src", "auth.ts"), "export function render(){ /* invoice pdf */ }\n");
    rt.touch(root, true);
    await settle(rt, root);
    const r = await rt.search(root, "invoice render");
    expect(r.hits.slice(0, 2).map((h) => h.path).sort()).toEqual(["src/auth.ts", "src/invoice.ts"]);
  });

  test("model not installed: download starts in the background, search still returns at once", async () => {
    const { base, root } = project();
    let downloads = 0;
    const rt = runtime(base, { installed: () => false, download: async () => { downloads++; await new Promise((r) => setTimeout(r, 200)); } });
    const t = Date.now();
    expect((await rt.search(root, "retry")).hits).toEqual([]);
    expect(Date.now() - t).toBeLessThan(300);
    expect(downloads).toBe(1);
    expect(rt.status).toBe("downloading model");
  });

  test("a slow device fails the self-test and drops to cloud (or off)", async () => {
    const { base, root } = project();
    const rt = runtime(base, { loadEmbedder: async () => fakeEmbedder({ slowMs: 600 }), cloudAvailable: true });
    await rt.search(root, "x");
    expect(await rt.embedder()).toBeNull();
    expect(rt.tier).toBe("cloud");
    expect(rt.tierReasons[0]).toMatch(/self-test too slow/);
  }, 15_000);

  test("search honours the time budget", async () => {
    const { base, root } = project();
    const rt = runtime(base);
    await rt.search(root, "x");
    await settle(rt, root);
    (rt as any).emb = fakeEmbedder({ slowMs: 1500 });
    const t = Date.now();
    expect((await rt.search(root, "retry", { budgetMs: 200 })).hits).toEqual([]);
    expect(Date.now() - t).toBeLessThan(600);
  });

  test("cloud tier: query goes to Papr Memory code_search, restricted to this root's blobs", async () => {
    const { base, root } = project();
    const calls: any[] = [];
    const cloud = { post: async (p: string, o: { body: any }) => {
      calls.push({ p, body: o.body });
      const sha = o.body.code_search?.blob_shas?.[0];
      return { data: { memories: sha ? [{ score: 0.9, customMetadata: { blob_sha: sha, chunk: 0, line_start: 1, line_end: 1, score: 0.9 } }] : [] } };
    } };
    const rt = runtime(base, { tierOverride: "cloud", cloud: async () => cloud, cloudAvailable: true });
    const r = await rt.search(root, "retry upload");
    expect(r.tier).toBe("cloud");
    expect(calls[0]!.p).toBe("/v1/memory/search");
    expect(calls[0]!.body.code_search.blob_shas).toHaveLength(3);
    expect(r.hits).toHaveLength(1);
  });

  test("off tier (no model, no cloud): [] and grep carries on", async () => {
    const { base, root } = project();
    const rt = runtime(base, { tierOverride: "off" });
    expect(await rt.search(root, "retry")).toEqual({ tier: "off", hits: [] });
  });
});

test("available memory on macOS counts reclaimable pages, not just free", async () => {
  const { availableMemBytes } = await import("../../src/core/tools/codeEmbed/deviceHealth.js");
  const os = await import("os");
  // availableMemBytes() is cached up to 10s and freemem() moves between reads,
  // so allow slack; reclaimable pages make the real gap far larger than this.
  const slack = 256 * 1024 * 1024;
  expect(availableMemBytes()).toBeGreaterThanOrEqual(os.freemem() - slack);
});

describe("merge into the pointer ranking", () => {
  test("device hits lead, memory hits not already present follow below them", () => {
    const merged = mergeDeviceHits(
      [{ path: "src/upload.ts", score: 0.7, lineStart: 1, lineEnd: 9 }, { path: "src/auth.ts", score: 0.5, lineStart: 1, lineEnd: 3 }],
      [{ path: "/Users/x/Papr/apps/id/src/auth.ts", score: 0.99 }, { path: "/Users/x/Papr/apps/id/src/db.ts", score: 0.98 }],
    );
    expect(merged.map((m) => m.path)).toEqual(["src/upload.ts", "src/auth.ts", "/Users/x/Papr/apps/id/src/db.ts"]);
    expect(merged[2]!.score).toBeLessThan(0.5);
  });
  test("block names the backend", () => {
    const b = deviceHitsBlock({ tier: "local", backend: "CoreMLEmbedder", hits: [{ path: "a.ts", score: 0.61234, lineStart: 1, lineEnd: 20 }] });
    expect(b).toContain("Neural Engine");
    expect(b).toContain("a.ts:1-20  (0.612)");
  });
});
