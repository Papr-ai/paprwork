// Context Bench over the SHIPPED earlier-context search (src/core/tools/contextSearch), not the Python re-implementation.
//
//   tsx scripts/context-bench/shipped.mts <dataDir> [--jev] [--out results_shipped.json]
//
// Loads corpus.jsonl into a real ContextStore (FTS5 + vecs), uses the cached on-device 0.6B vectors the Python runner
// uses (ane_D.f32 / ane_Q.f32, written from vec_ane-0.6b.npz), runs searchContext() for each of the 94 text questions
// and scores Hit@K with run.py's judge (gold strings in the returned text; chat_full = the exact earlier message, >= 95%).
// --jev calls live Jev through the Papr proxy (PAPR_API_KEY) with the shipped caller.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ContextStore } from "../../src/core/tools/contextSearch/store.js";
import { searchContext, type JevRerankCall } from "../../src/core/tools/contextSearch/search.js";
import type { Unit } from "../../src/core/tools/contextSearch/units.js";

const [dataDir] = process.argv.slice(2) as [string];
const flag = (k: string) => process.argv.includes(k);
const opt = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const useJev = flag("--jev");
const THIS_CHAT = process.env.CTX_BENCH_TARGET_CHAT ?? "9fdc1282";
const DIM = 1024;

const U = fs.readFileSync(path.join(dataDir, "corpus.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const Q = (JSON.parse(fs.readFileSync(path.join(dataDir, "questions.json"), "utf8")) as any[]).filter((q) => q.source !== "graph_or_db");
const f32 = (f: string) => { const b = fs.readFileSync(path.join(dataDir, f)); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const D = f32("ane_D.f32"), QV = f32("ane_Q.f32");
const allQ = JSON.parse(fs.readFileSync(path.join(dataDir, "questions.json"), "utf8")) as any[];
const qIndex = new Map(allQ.map((q, i) => [q.id, i]));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctxbench-"));
const store = ContextStore.open(path.join(dir, "index.db"));
// One source per parent (a message / doc section), windows exactly as the frozen corpus cut them.
const byParent = new Map<string, any[]>();
for (const u of U) byParent.set(u.parent, [...(byParent.get(u.parent) ?? []), u]);
const rowOf = new Map<string, number>();
for (const [parent, ws] of byParent) {
  const units: Unit[] = ws.map((u: any, w: number) => ({
    id: u.id, kind: u.kind, parent, window: w, text: u.text,
    chatId: u.chat, messageId: u.kind === "chat" ? String(u.msg) : undefined, role: u.role, ts: u.ts, title: u.title ?? u.doc,
  }));
  store.replaceSource(parent, "bench", units);
}
for (const r of store.db.prepare(`SELECT rowid, id FROM units`).all() as Array<{ rowid: number; id: string }>) rowOf.set(r.id, r.rowid);
store.putVecs(U.map((u, i) => ({ rowid: rowOf.get(u.id)!, vec: D.subarray(i * DIM, (i + 1) * DIM) })));

// --arms bm25 | dense | bm25,dense: per-arm parity against the Python runner.
const armStore = (arms: string): ContextStore =>
  arms.includes("bm25") ? store : (Object.assign(Object.create(store), { bm25: () => [] }) as ContextStore);

let jev: JevRerankCall | null = null;
if (useJev) {
  const key = process.env.PAPR_API_KEY?.trim();
  if (!key) throw new Error("--jev needs PAPR_API_KEY");
  const url = (process.env.PAPR_MEMORY_URL ?? "https://memory.papr.ai").replace(/\/$/, "") + "/v1/typesafe/systemone";
  jev = async ({ state, questions, timeoutMs }) => {
    const r = await fetch(url, { method: "POST", headers: { "X-API-Key": key, "Content-Type": "application/json" }, body: JSON.stringify({ model: "jev-latest", state, questions }), signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`Jev HTTP ${r.status}`);
    return (await r.json()) as { answers?: Record<string, unknown> };
  };
}

function judge(q: any, hits: Array<{ kind: string; chatId?: string; ref: string; text: string }>): boolean {
  if (q.kind === "full") {
    const want = byParent.get(`c:${THIS_CHAT}:${q.gold_msg}`);
    if (!want) return false;
    const full = want[0].text + want.slice(1).map((w: any) => w.text.slice(200)).join("");
    return hits.some((h) => h.kind === "chat" && h.chatId === THIS_CHAT && h.ref === String(q.gold_msg) && h.text.length >= full.length * 0.95);
  }
  const text = hits.map((h) => h.text).join("\n").toLowerCase();
  return q.gold.filter((g: string) => text.includes(g.toLowerCase())).length >= q.need;
}

const Ks = [3, 5, 10];
const res: Record<number, { hits: number; tokens: number; byCat: Record<string, [number, number]>; misses: string[] }> = {};
for (const K of Ks) res[K] = { hits: 0, tokens: 0, byCat: {}, misses: [] };
const lat: number[] = [];
let jevFail = 0;
const t0 = Date.now();
for (const q of Q) {
  const qi = qIndex.get(q.id)!;
  const qv = QV.subarray(qi * DIM, (qi + 1) * DIM);
  const arms = opt("--arms") ?? "bm25,dense";
  const r = await searchContext(q.query, { store: armStore(arms), embedQuery: arms.includes("dense") ? async () => qv : undefined, jev }, { k: 10 });
  lat.push(r.ms);
  if (useJev && r.arms.jev !== "used") jevFail++;
  for (const K of Ks) {
    const top = r.hits.slice(0, K);
    const ok = judge(q, top);
    const s = res[K]!;
    s.hits += ok ? 1 : 0;
    s.tokens += top.reduce((n, h) => n + Math.max(1, Math.floor(h.text.length / 4)), 0);
    const c = (s.byCat[q.cat] ??= [0, 0]);
    c[0] += ok ? 1 : 0; c[1]++;
    if (!ok) s.misses.push(q.id);
  }
}
lat.sort((a, b) => a - b);
const out = Ks.map((K) => ({
  method: `shipped searchContext (bm25+dense${useJev ? "+jev" : ""}, whole message)`, K, n: Q.length, hits: res[K]!.hits,
  tokens: Math.round(res[K]!.tokens / Q.length), p50_ms: lat[Math.floor(lat.length / 2)], p95_ms: lat[Math.floor(lat.length * 0.95)],
  by_cat: Object.fromEntries(Object.entries(res[K]!.byCat).map(([c, [h, n]]) => [c, `${h}/${n}`])), misses: res[K]!.misses,
}));
for (const o of out) console.log(`K=${o.K}  hits ${o.hits}/${o.n}  tokens ${o.tokens}  p50 ${o.p50_ms} ms  p95 ${o.p95_ms} ms  ${JSON.stringify(o.by_cat)}`);
if (useJev) console.log("jev failures:", jevFail);
console.log(`(${Math.round((Date.now() - t0) / 1000)} s, ${store.stats().units} windows)`);
const outFile = opt("--out");
if (outFile) fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
store.close();
fs.rmSync(dir, { recursive: true, force: true });
