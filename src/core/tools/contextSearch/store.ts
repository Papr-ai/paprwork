/**
 * On-device index for earlier context: chat messages + Papr documents. One SQLite file (data/context-search/index.db):
 *
 *   units(id, kind, parent, win, text, chat_id, message_id, role, ts, title)  one 2,000-char window (units.ts)
 *   units_fts (FTS5, external content = units)                                BM25 over the same tokens as Context Bench
 *   vecs(id, vec BLOB)                                                         papr-embed-code-1-0.6b, filled in the background
 *   sources(key, sig)                                                          what was indexed (chat message / doc file)
 *
 * The text lives here so search can hand back a whole message without opening chats.db. Vectors are int8 (one scale
 * per row): 165k windows x 1024 dims is ~170 MB in memory instead of ~680 MB, and on Context Bench int8 scores the
 * same as float32 (57 vs 57 at K=5). Brute-force dot product, newest MAX_VECTORS windows only.
 */
import Database from "better-sqlite3";
import type { Unit } from "./units.js";
import { joinWindows } from "./units.js";

type Db = InstanceType<typeof Database>;

/** Dense search covers the newest this-many windows (BM25 covers everything). */
export const MAX_VECTORS = 200_000;

export function quantize(v: Float32Array): { q: Int8Array; scale: number } {
  let m = 0;
  for (let i = 0; i < v.length; i++) m = Math.max(m, Math.abs(v[i]!));
  const scale = m / 127 || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i]! / scale);
  return { q, scale };
}

export interface UnitRow extends Unit {
  rowid: number;
}

/** FTS5 query from free text: each token quoted (so `#473`, `34.120.11.4`, `$2.29` are literal), ORed. */
export function ftsQuery(text: string): string | null {
  const toks = [...new Set((text.toLowerCase().match(/[a-z0-9$%#.@_-]+/g) ?? []).filter((t) => t.length > 1 || /\d/.test(t)))].slice(0, 64);
  return toks.length ? toks.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ") : null;
}

export class ContextStore {
  private vecCache: { ids: number[]; data: Int8Array; scale: Float32Array } | null = null;

  constructor(readonly db: Db, readonly dim = 1024) {
    db.pragma("journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS units (
        rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, parent TEXT NOT NULL, win INTEGER NOT NULL,
        text TEXT NOT NULL, chat_id TEXT, message_id TEXT, role TEXT, ts TEXT, title TEXT, source TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS units_parent ON units(parent, win);
      CREATE INDEX IF NOT EXISTS units_source ON units(source);
      CREATE VIRTUAL TABLE IF NOT EXISTS units_fts USING fts5(text, content='units', content_rowid='rowid',
        tokenize="unicode61 tokenchars '$%#.@_-'");
      CREATE TRIGGER IF NOT EXISTS units_ai AFTER INSERT ON units BEGIN
        INSERT INTO units_fts(rowid, text) VALUES (new.rowid, new.text); END;
      CREATE TRIGGER IF NOT EXISTS units_ad AFTER DELETE ON units BEGIN
        INSERT INTO units_fts(units_fts, rowid, text) VALUES ('delete', old.rowid, old.text); END;
      CREATE TABLE IF NOT EXISTS vecs (rowid INTEGER PRIMARY KEY, q BLOB NOT NULL, scale REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS vec_skip (rowid INTEGER PRIMARY KEY, why TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sources (key TEXT PRIMARY KEY, sig TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  static open(file: string, dim = 1024): ContextStore {
    return new ContextStore(new Database(file), dim);
  }

  getMeta(k: string): string | null {
    return (this.db.prepare(`SELECT value FROM meta WHERE key=?`).get(k) as { value: string } | undefined)?.value ?? null;
  }
  setMeta(k: string, v: string): void {
    this.db.prepare(`INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(k, v);
  }

  sourceSig(key: string): string | null {
    return (this.db.prepare(`SELECT sig FROM sources WHERE key=?`).get(key) as { sig: string } | undefined)?.sig ?? null;
  }

  /** Replace everything a source (one chat message, one document) contributed. Vectors of changed windows are dropped. */
  replaceSource(key: string, sig: string, units: Unit[]): void {
    this.db.transaction(() => {
      this.removeSourceInner(key);
      const ins = this.db.prepare(
        `INSERT INTO units(id, kind, parent, win, text, chat_id, message_id, role, ts, title, source) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const u of units) ins.run(u.id, u.kind, u.parent, u.window, u.text, u.chatId ?? null, u.messageId ?? null, u.role ?? null, u.ts ?? null, u.title ?? null, key);
      this.db.prepare(`INSERT INTO sources(key, sig) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET sig=excluded.sig`).run(key, sig);
    })();
    this.vecCache = null;
  }

  removeSource(key: string): void {
    this.db.transaction(() => this.removeSourceInner(key))();
    this.vecCache = null;
  }

  private removeSourceInner(key: string): void {
    this.db.prepare(`DELETE FROM vecs WHERE rowid IN (SELECT rowid FROM units WHERE source=?)`).run(key);
    this.db.prepare(`DELETE FROM vec_skip WHERE rowid IN (SELECT rowid FROM units WHERE source=?)`).run(key);
    this.db.prepare(`DELETE FROM units WHERE source=?`).run(key);
    this.db.prepare(`DELETE FROM sources WHERE key=?`).run(key);
  }

  sourcesWithPrefix(prefix: string): string[] {
    return (this.db.prepare(`SELECT key FROM sources WHERE key >= ? AND key < ?`).all(prefix, prefix + "\uffff") as { key: string }[]).map((r) => r.key);
  }

  /** Windows still without a vector, newest first (recent chats are the likeliest to be asked about). */
  pending(limit: number): Array<{ rowid: number; text: string }> {
    return this.db
      .prepare(`SELECT u.rowid, u.text FROM units u LEFT JOIN vecs v ON v.rowid=u.rowid LEFT JOIN vec_skip k ON k.rowid=u.rowid
        WHERE v.rowid IS NULL AND k.rowid IS NULL ORDER BY u.ts DESC, u.rowid DESC LIMIT ?`)
      .all(limit) as Array<{ rowid: number; text: string }>;
  }

  putVecs(rows: Array<{ rowid: number; vec: Float32Array }>): void {
    const ins = this.db.prepare(`INSERT INTO vecs(rowid, q, scale) VALUES (?,?,?) ON CONFLICT(rowid) DO UPDATE SET q=excluded.q, scale=excluded.scale`);
    this.db.transaction(() => {
      for (const r of rows) {
        if (r.vec.length !== this.dim) throw new Error(`expected ${this.dim} dims, got ${r.vec.length}`);
        const { q, scale } = quantize(r.vec);
        ins.run(r.rowid, Buffer.from(q.buffer, q.byteOffset, q.byteLength), scale);
      }
    })();
    this.vecCache = null;
  }

  /** A window the model could not embed (too long for the backend, bad input): keyword search still finds it. */
  skipVec(rowid: number, why: string): void {
    this.db.prepare(`INSERT INTO vec_skip(rowid, why) VALUES (?,?) ON CONFLICT(rowid) DO UPDATE SET why=excluded.why`).run(rowid, why.slice(0, 200));
  }

  stats(): { units: number; embedded: number; sources: number } {
    const n = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    return { units: n(`SELECT COUNT(*) n FROM units`), embedded: n(`SELECT COUNT(*) n FROM vecs`), sources: n(`SELECT COUNT(*) n FROM sources`) };
  }

  /** BM25 top windows (rowids, best first). */
  bm25(text: string, limit = 50): number[] {
    const q = ftsQuery(text);
    if (!q) return [];
    try {
      return (this.db.prepare(`SELECT rowid FROM units_fts WHERE units_fts MATCH ? ORDER BY bm25(units_fts) LIMIT ?`).all(q, limit) as { rowid: number }[]).map((r) => r.rowid);
    } catch {
      return [];
    }
  }

  /** Cosine top windows (rowids, best first) over every embedded window. */
  dense(q: Float32Array, limit = 50): number[] {
    const c = this.vectors();
    const n = c.ids.length;
    if (!n) return [];
    const dim = this.dim;
    const scores = new Float32Array(n);
    for (let r = 0; r < n; r++) {
      let s = 0;
      const o = r * dim;
      for (let d = 0; d < dim; d++) s += c.data[o + d]! * q[d]!;
      scores[r] = s * c.scale[r]!;
    }
    const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => scores[b]! - scores[a]!);
    return idx.slice(0, limit).map((i) => c.ids[i]!);
  }

  private vectors(): { ids: number[]; data: Int8Array; scale: Float32Array } {
    if (this.vecCache) return this.vecCache;
    const rows = this.db
      .prepare(`SELECT v.rowid, v.q, v.scale FROM vecs v JOIN units u ON u.rowid=v.rowid ORDER BY u.ts DESC, v.rowid DESC LIMIT ?`)
      .all(MAX_VECTORS) as Array<{ rowid: number; q: Buffer; scale: number }>;
    const data = new Int8Array(rows.length * this.dim);
    const scale = new Float32Array(rows.length);
    rows.forEach((r, i) => {
      data.set(new Int8Array(r.q.buffer, r.q.byteOffset, this.dim), i * this.dim);
      scale[i] = r.scale;
    });
    this.vecCache = { ids: rows.map((r) => r.rowid), data, scale };
    return this.vecCache;
  }

  units(rowids: number[]): Map<number, UnitRow> {
    const out = new Map<number, UnitRow>();
    if (!rowids.length) return out;
    const get = this.db.prepare(`SELECT * FROM units WHERE rowid=?`);
    for (const id of rowids) {
      const r = get.get(id) as any;
      if (r) out.set(id, { rowid: r.rowid, id: r.id, kind: r.kind, parent: r.parent, window: r.win, text: r.text, chatId: r.chat_id ?? undefined, messageId: r.message_id ?? undefined, role: r.role ?? undefined, ts: r.ts ?? undefined, title: r.title ?? undefined });
    }
    return out;
  }

  /** The whole message / document section a window belongs to. */
  parentText(parent: string): string {
    const ws = this.db.prepare(`SELECT text FROM units WHERE parent=? ORDER BY win`).all(parent) as { text: string }[];
    return joinWindows(ws.map((w) => w.text));
  }

  close(): void {
    this.db.close();
  }
}
