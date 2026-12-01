// Code Bench: embed the replay rows' queries on this Mac with the SHIPPED Neural Engine embedder (CoreMLEmbedder), so query shapes can be compared on the cached chunk vectors without a GPU run.
//
//   tsx scripts/curation-bench/embed-queries-local.mts <dataDir> <vecDir> <modelRoot>
//
// Writes <vecDir>/queries_{pattern,request,reqpat}_local.{json,npy} (f16, same layout as embed_chunks.py):
//   pattern  the grep pattern alone (what deviceHitsForGrep sent before)
//   request  the user's message alone
//   reqpat   codeSearchQuery(pattern, userRequest): what deviceHitsForGrep sends now
import * as fs from "fs";
import * as path from "path";
import { CoreMLEmbedder, COREML_MODEL, helperPath } from "../../src/core/tools/codeEmbed/coremlEmbedder.js";
import { modelDir } from "../../src/core/tools/codeEmbed/embedder.js";
import { codeSearchQuery } from "../../src/core/tools/codeEmbed/searchQuery.js";
import { detectGrep } from "./lib.mts";

const [dataDir, vecDir, modelRoot] = process.argv.slice(2) as [string, string, string];
const S = JSON.parse(fs.readFileSync(path.join(dataDir, "set.json"), "utf8")) as Record<"miss" | "ctrl", any[]>;
const rows = [...S.miss, ...S.ctrl];
// Neural Engine only (queries are short; no ONNX fallback loaded, so this stays light while the app runs).
const { Tokenizer }: any = await import("@huggingface/tokenizers");
const md = modelDir(modelRoot);
const tok = new Tokenizer(JSON.parse(fs.readFileSync(path.join(md, "tokenizer.json"), "utf8")), JSON.parse(fs.readFileSync(path.join(md, "tokenizer_config.json"), "utf8")));
const emb = await CoreMLEmbedder.start({ helper: process.env.PAPR_CODE_EMBED_HELPER ?? helperPath(), modelPath: path.join(md, COREML_MODEL), tok, fallback: null });
console.log("embedder:", emb.constructor.name);

function npyF16(vecs: Float32Array[], dim: number): Buffer {
  const header = `{'descr': '<f2', 'fortran_order': False, 'shape': (${vecs.length}, ${dim}), }`;
  const pad = 64 - ((10 + header.length + 1) % 64);
  const h = header + " ".repeat(pad % 64) + "\n";
  const pre = Buffer.alloc(10);
  pre.write("\x93NUMPY", 0, "latin1"); pre[6] = 1; pre[7] = 0; pre.writeUInt16LE(h.length, 8);
  const body = Buffer.alloc(vecs.length * dim * 2);
  const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  const toF16 = (x: number) => {
    f32[0] = x; const b = u32[0]!;
    const s = (b >>> 16) & 0x8000, e = ((b >>> 23) & 0xff) - 127 + 15, m = b & 0x7fffff;
    if (e <= 0) return s | ((m | 0x800000) >> (1 - e + 13));
    if (e >= 31) return s | 0x7c00;
    return s | (e << 10) | ((m + 0x1000) >> 13);
  };
  vecs.forEach((v, r) => { for (let d = 0; d < dim; d++) body.writeUInt16LE(toF16(v[d]!) & 0xffff, (r * dim + d) * 2); });
  return Buffer.concat([pre, Buffer.from(h, "latin1"), body]);
}

const shapes: Record<string, (r: any) => string> = {
  pattern: (r) => detectGrep(r.cmd) ?? r.cmd.slice(0, 200),
  request: (r) => (r.user_request ?? "").slice(0, 1200) || (detectGrep(r.cmd) ?? ""),
  reqpat: (r) => codeSearchQuery(detectGrep(r.cmd) ?? "", r.user_request),
};
for (const [name, fn] of Object.entries(shapes)) {
  const ids: string[] = [], vecs: Float32Array[] = [];
  const t = Date.now();
  for (const r of rows) {
    ids.push(r.iid);
    vecs.push(await emb.embedQuery(fn(r)));
  }
  fs.writeFileSync(path.join(vecDir, `queries_${name}_local.json`), JSON.stringify(ids));
  fs.writeFileSync(path.join(vecDir, `queries_${name}_local.npy`), npyF16(vecs, emb.dim));
  console.log(name, rows.length, "queries", `${Date.now() - t} ms`);
}
await emb.close();
