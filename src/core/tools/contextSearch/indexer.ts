/**
 * Keeps the context index (store.ts) in step with the user's chats (chats.db, read-only) and Papr documents
 * (documents/<slug>/content.md), and embeds new windows in the background.
 *
 *  - Chats: messages after a rowid cursor, plus a re-check of the newest RECHECK messages (streaming turns are written
 *    in place). Only user/assistant text (units.indexableMessage): no tool payloads, no injected system turns.
 *  - Documents: mtime + size signature per content.md; removed documents are dropped.
 *  - Embedding: newest windows first, a few at a time, only while the device allows background work (same rules as
 *    the code index: battery, Low Power Mode, heat, memory). BM25 works from the first sync, before any vector exists.
 */
import Database from "better-sqlite3";
import * as fs from "fs";
import * as path from "path";
import type { ContextStore } from "./store.js";
import { chatUnits, docUnits, indexableMessage } from "./units.js";
import { folderTitle, listFolderFiles, readFolderText } from "./folders.js";

export const CHAT_BATCH = 2_000;
export const RECHECK = 200;
export const EMBED_BATCH = 8;

export interface Embeds {
  embedDocuments(texts: string[]): Promise<Float32Array[]>;
}

export interface IndexerDeps {
  store: ContextStore;
  chatsDb: string | null;
  documentsDir: string | null;
  /** Plain folders the user allowed (folders.ts): their .md/.txt/.docx are indexed as documents. */
  folders?: () => string[];
  embedder: () => Promise<Embeds | null>;
  canRun: () => boolean;
}

const sig = (m: { content: string; incomplete?: number | null }) => `${m.content.length}:${m.content.slice(-32)}`;

export class ContextIndexer {
  private busy = false;
  constructor(private readonly d: IndexerDeps) {}

  /** New/changed chat messages since the last sync. Returns how many messages were (re)indexed. */
  syncChats(maxBatches = 50): number {
    const file = this.d.chatsDb;
    if (!file || !fs.existsSync(file)) return 0;
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try {
      db.pragma("busy_timeout = 2000");
      const titles = new Map<string, string>();
      for (const c of db.prepare(`SELECT id, title FROM chats`).all() as Array<{ id: string; title: string | null }>) titles.set(c.id, c.title ?? "");
      let cursor = Number(this.d.store.getMeta("chats.cursor") ?? 0);
      let n = 0;
      const page = db.prepare(
        `SELECT rowid AS r, id, chat_id, role, content, timestamp, incomplete FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?`,
      );
      for (let b = 0; b < maxBatches; b++) {
        const rows = page.all(cursor, CHAT_BATCH) as any[];
        if (!rows.length) break;
        // A turn still streaming (incomplete) is skipped here; the RECHECK pass below picks it up once it is done.
        for (const m of rows) {
          if (!m.incomplete) n += this.putMessage(m, titles);
          cursor = m.r;
        }
        this.d.store.setMeta("chats.cursor", String(cursor));
        if (rows.length < CHAT_BATCH) break;
      }
      // Newest messages again: a turn finished or was edited in place since we read it.
      for (const m of db.prepare(`SELECT rowid AS r, id, chat_id, role, content, timestamp, incomplete FROM messages WHERE rowid <= ? ORDER BY rowid DESC LIMIT ?`).all(cursor, RECHECK) as any[]) {
        if (!m.incomplete) n += this.putMessage(m, titles);
      }
      // Deleted chats: drop their messages.
      const live = new Set(titles.keys());
      const gone = new Set<string>();
      for (const key of this.d.store.sourcesWithPrefix("chat:")) {
        const chatId = key.split(":")[1]!;
        if (!live.has(chatId)) gone.add(key);
      }
      for (const key of gone) this.d.store.removeSource(key);
      return n;
    } finally {
      db.close();
    }
  }

  private putMessage(m: { id: string; chat_id: string; role: string; content: string; timestamp: string }, titles: Map<string, string>): number {
    const key = `chat:${m.chat_id}:${m.id}`;
    // Messages of deleted chats stay in chats.db: never index them.
    if (!titles.has(m.chat_id) || !indexableMessage(m.role, m.content)) {
      if (this.d.store.sourceSig(key)) this.d.store.removeSource(key);
      return 0;
    }
    const s = sig(m);
    if (this.d.store.sourceSig(key) === s) return 0;
    this.d.store.replaceSource(key, s, chatUnits({ chatId: m.chat_id, messageId: m.id, role: m.role, content: m.content.trim(), ts: m.timestamp, title: titles.get(m.chat_id) }));
    return 1;
  }

  /** documents/<slug>/content.md: add changed, drop removed. Returns how many documents were (re)indexed. */
  syncDocuments(): number {
    const dir = this.d.documentsDir;
    if (!dir || !fs.existsSync(dir)) return 0;
    let n = 0;
    const seen = new Set<string>();
    for (const slug of fs.readdirSync(dir)) {
      const file = path.join(dir, slug, "content.md");
      let st: fs.Stats;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const key = `doc:${slug}`;
      seen.add(key);
      const s = `${st.mtimeMs}:${st.size}`;
      if (this.d.store.sourceSig(key) === s) continue;
      this.d.store.replaceSource(key, s, docUnits(slug, fs.readFileSync(file, "utf8"), new Date(st.mtimeMs).toISOString()));
      n++;
    }
    for (const key of this.d.store.sourcesWithPrefix("doc:")) if (!seen.has(key)) this.d.store.removeSource(key);
    return n;
  }

  /** Allowed plain folders: add changed files, drop removed ones. Returns how many files were (re)indexed. */
  async syncFolders(): Promise<number> {
    const roots = this.d.folders?.() ?? [];
    let n = 0;
    const seen = new Set<string>();
    for (const root of roots) {
      for (const f of listFolderFiles(root)) {
        const key = `folder:${root}:${f.rel}`;
        seen.add(key);
        const s = `${f.mtimeMs}:${f.size}`;
        if (this.d.store.sourceSig(key) === s) continue;
        const text = await readFolderText(f.abs);
        if (!text?.trim()) {
          if (this.d.store.sourceSig(key)) this.d.store.removeSource(key);
          continue;
        }
        this.d.store.replaceSource(key, s, docUnits(folderTitle(root, f.rel), text, new Date(f.mtimeMs).toISOString()));
        n++;
      }
    }
    for (const key of this.d.store.sourcesWithPrefix("folder:")) if (!seen.has(key)) this.d.store.removeSource(key);
    return n;
  }

  /** Embed up to `max` pending windows. skipped says why nothing ran. */
  async embedPending(max = EMBED_BATCH): Promise<{ embedded: number; skipped: string | null }> {
    if (this.busy) return { embedded: 0, skipped: "busy" };
    if (!this.d.canRun()) return { embedded: 0, skipped: "device busy" };
    const emb = await this.d.embedder();
    if (!emb) return { embedded: 0, skipped: "no embedder" };
    const todo = this.d.store.pending(max);
    if (!todo.length) return { embedded: 0, skipped: null };
    this.busy = true;
    try {
      try {
        const vecs = await emb.embedDocuments(todo.map((t) => t.text));
        this.d.store.putVecs(todo.map((t, i) => ({ rowid: t.rowid, vec: vecs[i]! })));
        return { embedded: todo.length, skipped: null };
      } catch {
        // One bad window must not stall the queue: retry one by one, and set aside the ones that still fail.
        let ok = 0;
        for (const t of todo) {
          try {
            const [v] = await emb.embedDocuments([t.text]);
            this.d.store.putVecs([{ rowid: t.rowid, vec: v! }]);
            ok++;
          } catch (e) {
            this.d.store.skipVec(t.rowid, (e as Error)?.message ?? String(e));
          }
        }
        return { embedded: ok, skipped: ok ? null : "embed failed" };
      }
    } finally {
      this.busy = false;
    }
  }
}
