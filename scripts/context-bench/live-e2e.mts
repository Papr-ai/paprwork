// Live end-to-end check of the shipped earlier-context search on this Mac's REAL chats.db + documents/:
// ContextSearchRuntime syncs (read-only) into a scratch index, embeds the newest windows on the Neural Engine, and
// answers Context Bench questions with live Jev. Nothing is written outside <scratchDir>.
//
//   PAPR_API_KEY=... tsx scripts/context-bench/live-e2e.mts <chats.db> <documentsDir> <modelRoot> <scratchDir> [questions.json] [embedN]
import * as fs from "fs";
import * as path from "path";
import { CoreMLEmbedder, COREML_MODEL, helperPath } from "../../src/core/tools/codeEmbed/coremlEmbedder.js";
import { modelDir } from "../../src/core/tools/codeEmbed/embedder.js";
import { ContextSearchRuntime } from "../../src/core/tools/contextSearch/runtime.js";
import type { JevRerankCall } from "../../src/core/tools/contextSearch/search.js";

const [chatsDb, docsDir, modelRoot, scratch, qFile, embedN = "4000"] = process.argv.slice(2) as string[];
const md = modelDir(modelRoot!);
const { Tokenizer }: any = await import("@huggingface/tokenizers");
const tok = new Tokenizer(JSON.parse(fs.readFileSync(path.join(md, "tokenizer.json"), "utf8")), JSON.parse(fs.readFileSync(path.join(md, "tokenizer_config.json"), "utf8")));
const emb = await CoreMLEmbedder.start({ helper: process.env.PAPR_CODE_EMBED_HELPER ?? helperPath(), modelPath: path.join(md, COREML_MODEL), tok, fallback: null });
// No ONNX fallback here: a window over the Neural Engine's 1,024 tokens is set aside by the indexer (vec_skip).
const model = {
  embedQuery: (t: string, i?: string) => emb.embedQuery(t, i),
  embedDocuments: async (ts: string[]) => {
    const out: Float32Array[] = [];
    for (const t of ts) out.push(...(await emb.embedDocuments([t])));
    return out;
  },
};
const key = process.env.PAPR_API_KEY?.trim();
const jev: JevRerankCall | null = key
  ? async ({ state, questions, timeoutMs }) => {
      const r = await fetch("https://memory.papr.ai/v1/typesafe/systemone", { method: "POST", headers: { "X-API-Key": key, "Content-Type": "application/json" }, body: JSON.stringify({ model: "jev-latest", state, questions }), signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`Jev HTTP ${r.status}`);
      return (await r.json()) as { answers?: Record<string, unknown> };
    }
  : null;

fs.mkdirSync(scratch!, { recursive: true });
const rt = new ContextSearchRuntime({ dataDir: scratch!, chatsDb: chatsDb!, documentsDir: docsDir!, model: async () => model, canRun: () => true, jev });
let t = Date.now();
rt.sync(true);
console.log(`sync: ${Date.now() - t} ms`, rt.info());
// Embed the newest N windows (the background loop does the rest over time).
t = Date.now();
let done = 0;
while (done < Number(embedN)) {
  const r = await rt.indexer.embedPending(16);
  if (!r.embedded) break;
  done += r.embedded;
}
console.log(`embedded ${done} windows in ${Math.round((Date.now() - t) / 1000)} s (${Math.round((Date.now() - t) / Math.max(1, done))} ms/window)`);

const Q = qFile ? (JSON.parse(fs.readFileSync(qFile, "utf8")) as any[]).filter((q) => q.source !== "graph_or_db") : [];
let hits = 0, n = 0;
const lat: number[] = [];
for (const q of Q) {
  const r = await rt.search(q.query, { k: 5 });
  lat.push(r.ms);
  const text = r.hits.map((h) => h.text).join("\n").toLowerCase();
  const ok = q.kind === "full" ? r.hits.some((h) => (q.gold as string[]).some((g) => h.text.toLowerCase().includes(g.toLowerCase()))) : (q.gold as string[]).filter((g) => text.includes(g.toLowerCase())).length >= q.need;
  hits += ok ? 1 : 0; n++;
  if (n <= 3) console.log(`Q: ${q.query.slice(0, 80)} -> ${ok ? "HIT" : "miss"}; arms ${JSON.stringify(r.arms)}; top: ${r.hits[0]?.title} / ${r.hits[0]?.text.slice(0, 100).replace(/\n/g, " ")}`);
}
lat.sort((a, b) => a - b);
if (n) console.log(`live K=5: ${hits}/${n} (gold anywhere in the 5 whole messages; corpus = all chats, not the frozen bench cut) p50 ${lat[Math.floor(n / 2)]} ms p95 ${lat[Math.floor(n * 0.95)]} ms`);
console.log("index:", rt.info(), `${Math.round(fs.statSync(path.join(scratch!, "context-search", "index.db")).size / 1e6)} MB on disk`);
rt.close();
await emb.close();
