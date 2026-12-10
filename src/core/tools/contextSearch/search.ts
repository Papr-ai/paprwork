/**
 * Earlier-context search: the Context Bench v1 winner, shipped.
 *
 *   BM25 (FTS5) top 50  ─┐
 *                        ├─ reciprocal-rank fusion (k = 60) ─ Jev rerank of the top 20 ─ whole message / doc section
 *   0.6B cosine top 50 ──┘
 *
 * Bench (94 text questions, chats + docs): bm25+dense+jev, whole message = 80 at K=3, 83 at K=5, 11 of 12 "bring back
 * that message"; production memory search = 39 at K=5. Each piece degrades on its own: no model yet -> BM25 only; Jev
 * offline or over budget -> fused order. Never throws.
 */
import type { ContextStore, UnitRow } from "./store.js";

export const RRF_K = 60;
export const POOL = 50;
export const JEV_TOP = 20;
export const JEV_SNIPPET_CHARS = 900;
export const JEV_BUDGET_MS = 2_500;
/** A whole message can be a 20k-char paste: the agent gets at most this much of one result. */
export const MAX_RESULT_CHARS = 12_000;

/** Query instruction the context vectors were tuned/benched with (free text; the code one asks for source files). */
export const CONTEXT_QUERY_INSTRUCTION =
  "Given a question about past work, retrieve the conversation message or document passage that answers it";

export interface ContextHit {
  kind: "chat" | "doc";
  /** chat: message id; doc: slug#section */
  ref: string;
  chatId?: string;
  title?: string;
  role?: string;
  ts?: string;
  /** The whole message or doc section (capped at MAX_RESULT_CHARS). */
  text: string;
  /** Rank evidence: which arms found it and Jev's probability when it ran. */
  why: { bm25?: number; dense?: number; jev?: number };
}

export interface ContextSearchResult {
  hits: ContextHit[];
  arms: { bm25: boolean; dense: boolean; jev: "used" | "off" | "failed" };
  ms: number;
}

export type JevRerankCall = (args: {
  state: Record<string, unknown>;
  questions: Record<string, { type: "noul"; instructions: string }>;
  timeoutMs: number;
}) => Promise<{ answers?: Record<string, unknown> }>;

export interface SearchDeps {
  store: ContextStore;
  /** Query vector, or null when the model is not loaded (BM25 alone then). */
  embedQuery?: (text: string) => Promise<Float32Array | null>;
  /** Jev caller; omit or return null to skip the rerank. */
  jev?: JevRerankCall | null;
}

export function rrf(lists: number[][], k = RRF_K): number[] {
  const sc = new Map<number, number>();
  for (const L of lists) L.forEach((id, r) => sc.set(id, (sc.get(id) ?? 0) + 1 / (k + r)));
  return [...sc.keys()].sort((a, b) => sc.get(b)! - sc.get(a)!);
}

export async function jevOrder(
  query: string,
  cands: UnitRow[],
  call: JevRerankCall,
  timeoutMs = JEV_BUDGET_MS,
): Promise<Array<{ rowid: number; p: number }> | null> {
  if (cands.length < 2) return null;
  const state = {
    question: query.slice(0, 600),
    candidates: Object.fromEntries(cands.map((u, j) => [`c${j}`, u.text.slice(0, JEV_SNIPPET_CHARS)])),
  };
  const questions = Object.fromEntries(
    cands.map((_, j) => [`c${j}`, { type: "noul" as const, instructions: `Does candidate c${j} contain the information that answers the question?` }]),
  );
  try {
    const out = await Promise.race([
      call({ state, questions, timeoutMs }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("jev budget")), timeoutMs + 50).unref?.()),
    ]);
    const p = cands.map((u, j) => ({ rowid: u.rowid, p: (out.answers?.[`c${j}`] as { noul?: unknown } | undefined)?.noul }));
    if (p.some((x) => typeof x.p !== "number" || !Number.isFinite(x.p))) return null;
    return (p as Array<{ rowid: number; p: number }>).sort((a, b) => b.p - a.p);
  } catch {
    return null;
  }
}

export async function searchContext(query: string, d: SearchDeps, opts: { k?: number; jev?: boolean; kind?: "chat" | "doc"; chatId?: string; titlePrefix?: string } = {}): Promise<ContextSearchResult> {
  const t0 = Date.now();
  const k = opts.k ?? 5;
  const keep = (u: UnitRow | undefined) => !!u && (!opts.kind || u.kind === opts.kind) && (!opts.chatId || u.chatId === opts.chatId) && (!opts.titlePrefix || !!u.title?.startsWith(opts.titlePrefix));
  const filtered = opts.kind || opts.chatId || opts.titlePrefix;
  const pool = filtered ? POOL * 4 : POOL;

  const lex = d.store.bm25(query, pool);
  let vec: number[] = [];
  let denseOk = false;
  try {
    const q = d.embedQuery ? await d.embedQuery(query) : null;
    if (q) {
      vec = d.store.dense(q, pool);
      denseOk = vec.length > 0;
    }
  } catch {}
  let order = rrf([lex, vec].filter((l) => l.length));
  const rows = d.store.units(order.slice(0, pool * 2));
  order = order.filter((id) => keep(rows.get(id)));

  let jev: ContextSearchResult["arms"]["jev"] = "off";
  const pj = new Map<number, number>();
  if (opts.jev !== false && d.jev && order.length > 1) {
    const top = order.slice(0, JEV_TOP).map((id) => rows.get(id)!);
    const j = await jevOrder(query, top, d.jev);
    if (j) {
      jev = "used";
      j.forEach((x) => pj.set(x.rowid, x.p));
      order = [...j.map((x) => x.rowid), ...order.slice(JEV_TOP)];
    } else jev = "failed";
  }

  // Whole message / doc section, one result per parent.
  const lexRank = new Map(lex.map((id, i) => [id, i + 1]));
  const vecRank = new Map(vec.map((id, i) => [id, i + 1]));
  const seen = new Set<string>();
  const hits: ContextHit[] = [];
  for (const id of order) {
    const u = rows.get(id);
    if (!u || seen.has(u.parent)) continue;
    seen.add(u.parent);
    const full = d.store.parentText(u.parent);
    hits.push({
      kind: u.kind,
      ref: u.kind === "chat" ? u.messageId! : `${u.title}#${u.parent.split(":").pop()}`,
      chatId: u.chatId,
      title: u.title,
      role: u.role,
      ts: u.ts,
      text: full.length > MAX_RESULT_CHARS ? `${full.slice(0, MAX_RESULT_CHARS)}\n… [${full.length - MAX_RESULT_CHARS} more chars]` : full,
      why: { bm25: lexRank.get(id), dense: vecRank.get(id), jev: pj.has(id) ? Math.round(pj.get(id)! * 1000) / 1000 : undefined },
    });
    if (hits.length >= k) break;
  }
  return { hits, arms: { bm25: lex.length > 0, dense: denseOk, jev }, ms: Date.now() - t0 };
}
