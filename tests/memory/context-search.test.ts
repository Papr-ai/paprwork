/**
 * On-device earlier-context search (chats + Papr documents): windows cut like Context Bench, BM25 + 0.6B fused,
 * Jev rerank with a budget, whole messages back, incremental sync from chats.db, and the query the code search embeds.
 */
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, describe, expect, test } from "vitest";
import { codeSearchQuery, patternWords } from "../../src/core/tools/codeEmbed/searchQuery.js";
import { contextBlock, toOnDeviceContext } from "../../src/core/tools/contextSearch/format.js";
import { ContextIndexer } from "../../src/core/tools/contextSearch/indexer.js";
import { ContextSearchRuntime, contextSearchEnabled } from "../../src/core/tools/contextSearch/runtime.js";
import { jevOrder, rrf, searchContext, type JevRerankCall } from "../../src/core/tools/contextSearch/search.js";
import { ContextStore, ftsQuery, quantize } from "../../src/core/tools/contextSearch/store.js";
import { chatUnits, docUnits, indexableMessage, joinWindows, windows } from "../../src/core/tools/contextSearch/units.js";
import { detectPaprChatGrepCommand, detectPaprContextGrepCommand, detectPaprGrepCommand } from "../../src/core/tools/bash.js";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(path.join(tmpdir(), "ctxs-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// Toy embedder: one dimension per topic word, so "dense" finds paraphrases BM25 cannot.
const TOPICS = [["investor", "fund", "vc"], ["mongodb", "database", "allowlist"], ["pricing", "price", "seat"], ["embedding", "model", "vector"]];
const vec = (t: string) => {
  const v = new Float32Array(1024).fill(0.001);
  const l = t.toLowerCase();
  TOPICS.forEach((ws, i) => { if (ws.some((w) => l.includes(w))) v[i] = 1; });
  let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n);
  return v.map((x) => x / n);
};
const model = { embedQuery: async (t: string) => vec(t), embedDocuments: async (ts: string[]) => ts.map(vec) };

function chatsDb(dir: string, msgs: Array<[string, string, string, string?]>) {
  const db = new Database(path.join(dir, "chats.db"));
  db.exec(`CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT); CREATE TABLE messages (id TEXT PRIMARY KEY, chat_id TEXT, role TEXT, content TEXT, timestamp TEXT, incomplete INTEGER DEFAULT 0);`);
  db.prepare(`INSERT INTO chats VALUES ('c1', 'Fundraising'), ('c2', 'Infra')`).run();
  const ins = db.prepare(`INSERT INTO messages(id, chat_id, role, content, timestamp) VALUES (?,?,?,?,?)`);
  msgs.forEach(([id, chat, role, content], i) => ins.run(id, chat, role, content, `2026-11-0${1 + (i % 9)}T10:00:00Z`));
  return db;
}

describe("windows and parents", () => {
  test("2,000-char windows with 200 overlap rebuild the whole message", () => {
    const t = Array.from({ length: 5000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const ws = windows(t);
    expect(ws.map((w) => w.length)).toEqual([2000, 2000, 1400]);
    expect(joinWindows(ws)).toBe(t);
    expect(windows("short")).toEqual(["short"]);
  });

  test("injected turns, tool rows and one-word replies are not indexed", () => {
    expect(indexableMessage("user", "Which IPs did I add to the dev MongoDB project?")).toBe(true);
    expect(indexableMessage("assistant", "Done. I added 34.120.11.4 to the allowlist.")).toBe(true);
    expect(indexableMessage("user", "ok thanks")).toBe(false);
    expect(indexableMessage("tool", "x".repeat(100))).toBe(false);
    expect(indexableMessage("user", "[SYSTEM NOTE: that step issued 1 tool call ...]")).toBe(false);
    expect(indexableMessage("user", "[__papr_continue__] Continue your previous response")).toBe(false);
    expect(indexableMessage("user", "=== JOB ENVIRONMENT ===\nJOB_DIR=...")).toBe(false);
  });

  test("documents split at headings; each section is a parent", () => {
    const u = docUnits("moat-v3", "# Moat\nintro\n## Tokens\nwe meter tokens\n### Traces\ntrace data");
    expect(new Set(u.map((x) => x.parent))).toEqual(new Set(["d:moat-v3:0", "d:moat-v3:1", "d:moat-v3:2"]));
    expect(chatUnits({ chatId: "c1", messageId: "m9", role: "user", content: "hello there friend", ts: "t" })[0]!.parent).toBe("c:c1:m9");
  });
});

describe("store", () => {
  test("FTS query keeps IPs, PR numbers and prices literal", () => {
    expect(ftsQuery("Which IP 34.120.11.4 for #473 at $2.29?")).toBe('"which" OR "ip" OR "34.120.11.4" OR "for" OR "#473" OR "at" OR "$2.29"');
    expect(ftsQuery("?!")).toBeNull();
  });

  test("int8 vectors keep the ranking", () => {
    const v = vec("investor fund");
    const { q, scale } = quantize(v);
    let a = 0; for (let i = 0; i < v.length; i++) a += q[i]! * scale * v[i]!;
    expect(a).toBeGreaterThan(0.99);
  });

  test("replaceSource drops the old windows and their vectors", () => {
    const s = ContextStore.open(path.join(tmp(), "i.db"));
    s.replaceSource("chat:c1:m1", "a", chatUnits({ chatId: "c1", messageId: "m1", role: "user", content: "investor update for the fund", ts: "t" }));
    s.putVecs(s.pending(10).map((p) => ({ rowid: p.rowid, vec: vec(p.text) })));
    expect(s.stats()).toEqual({ units: 1, embedded: 1, sources: 1 });
    s.replaceSource("chat:c1:m1", "b", chatUnits({ chatId: "c1", messageId: "m1", role: "user", content: "pricing per seat changed", ts: "t" }));
    expect(s.stats()).toEqual({ units: 1, embedded: 0, sources: 1 });
    expect(s.bm25("investor")).toEqual([]);
    expect(s.bm25("seat").length).toBe(1);
    s.close();
  });
});

describe("search: BM25 + dense + Jev, whole message", () => {
  function seeded() {
    const s = ContextStore.open(path.join(tmp(), "i.db"));
    const long = `Status update. ${"Background detail. ".repeat(200)} The allowlist now has 34.120.11.4 and 35.201.9.8 on the dev MongoDB project.`;
    const msgs: Array<[string, string, string]> = [
      ["m1", "user", "Samir's fund, Caravela Capital, passed on the round"],
      ["m2", "assistant", long],
      ["m3", "assistant", "Pro is $20 per seat per month after the pricing change"],
      ["m4", "user", "Let's look at the embedding model latency on the Neural Engine"],
    ];
    for (const [id, role, content] of msgs) s.replaceSource(`chat:c1:${id}`, "x", chatUnits({ chatId: "c1", messageId: id, role, content, ts: `2026-11-0${id.slice(1)}T00:00:00Z`, title: "Fundraising" }));
    s.replaceSource("doc:pricing", "x", docUnits("pricing", "# Pricing\nEnterprise is custom.\n## Seats\nTeams buy seats annually."));
    s.putVecs(s.pending(100).map((p) => ({ rowid: p.rowid, vec: vec(p.text) })));
    return s;
  }

  test("rrf: an item both lists rank beats one list's top", () => {
    expect(rrf([[1, 2, 3], [3, 4, 1]])[0]).toBe(1);
  });

  test("keyword hit returns the WHOLE message, not the window", async () => {
    const s = seeded();
    const r = await searchContext("which IPs are on the MongoDB allowlist 34.120.11.4", { store: s, embedQuery: model.embedQuery }, { k: 3 });
    expect(r.arms).toEqual({ bm25: true, dense: true, jev: "off" });
    const top = r.hits[0]!;
    expect(top.ref).toBe("m2");
    expect(top.text.startsWith("Status update.")).toBe(true);
    expect(top.text).toContain("35.201.9.8");
    expect(top.text.length).toBeGreaterThan(3000);
    s.close();
  });

  test("dense finds a paraphrase BM25 alone misses", async () => {
    const s = seeded();
    const lexOnly = await searchContext("which VC dropped out", { store: s }, { k: 1 });
    const fused = await searchContext("which VC dropped out", { store: s, embedQuery: model.embedQuery }, { k: 1 });
    expect(lexOnly.hits[0]?.ref).not.toBe("m1");
    expect(fused.hits[0]!.ref).toBe("m1");
    s.close();
  });

  test("Jev reorders the fused top 20; offline Jev falls back to the fused order", async () => {
    const s = seeded();
    const jev: JevRerankCall = async ({ state }) => {
      const c = state.candidates as Record<string, string>;
      return { answers: Object.fromEntries(Object.entries(c).map(([k, t]) => [k, { noul: t.includes("$20 per seat") ? 0.99 : 0.01 }])) };
    };
    const r = await searchContext("what does pricing cost", { store: s, embedQuery: model.embedQuery, jev }, { k: 2 });
    expect(r.arms.jev).toBe("used");
    expect(r.hits[0]!.ref).toBe("m3");
    expect(r.hits[0]!.why.jev).toBeCloseTo(0.99);
    const down: JevRerankCall = async () => { throw new Error("offline"); };
    const r2 = await searchContext("what does pricing cost", { store: s, embedQuery: model.embedQuery, jev: down }, { k: 2 });
    expect(r2.arms.jev).toBe("failed");
    expect(r2.hits.length).toBe(2);
    s.close();
  });

  test("Jev past its budget is dropped, the search still returns", async () => {
    const s = seeded();
    const slow: JevRerankCall = () => new Promise((r) => setTimeout(() => r({ answers: {} }), 5_000));
    const t = Date.now();
    const j = await jevOrder("q", [...s.units([1, 2]).values()], slow, 100);
    expect(j).toBeNull();
    expect(Date.now() - t).toBeLessThan(1_000);
    s.close();
  });

  test("no model yet: BM25 alone; kind and chat filters apply", async () => {
    const s = seeded();
    const r = await searchContext("seats", { store: s, embedQuery: async () => null }, { k: 5, kind: "doc" });
    expect(r.arms.dense).toBe(false);
    expect(r.hits.every((h) => h.kind === "doc")).toBe(true);
    expect(r.hits[0]!.ref).toBe("pricing#1");
    const none = await searchContext("seats", { store: s }, { k: 5, chatId: "other" });
    expect(none.hits).toEqual([]);
    s.close();
  });

  test("formatting: structured for search_agent_memory, capped block for grep", async () => {
    const s = seeded();
    const r = await searchContext("MongoDB allowlist", { store: s, embedQuery: model.embedQuery }, { k: 3 });
    const o = toOnDeviceContext(r)!;
    expect(o.source).toMatch(/keyword \+ papr-embed/);
    expect(o.hits[0]!.where).toBe('chat "Fundraising" (c1) message m2');
    const b = contextBlock(r, 1, 500);
    expect(b).toContain("more chars; search_agent_memory returns it whole");
    s.close();
  });
});

describe("indexer: chats.db + documents, incremental", () => {
  test("indexes new messages, skips injected ones, follows edits and deleted chats", async () => {
    const dir = tmp();
    const db = chatsDb(dir, [
      ["m1", "c1", "user", "Samir from Caravela Capital passed"],
      ["m2", "c1", "user", "[SYSTEM NOTE: that step issued 1 tool call]"],
      ["m3", "c2", "assistant", "Added 34.120.11.4 to the dev MongoDB allowlist"],
    ]);
    const store = ContextStore.open(path.join(dir, "i.db"));
    const ix = new ContextIndexer({ store, chatsDb: path.join(dir, "chats.db"), documentsDir: null, embedder: async () => model, canRun: () => true });
    expect(ix.syncChats()).toBe(2);
    expect(ix.syncChats()).toBe(0);
    db.prepare(`INSERT INTO messages(id, chat_id, role, content, timestamp) VALUES ('m4','c1','assistant','Logged the pass in the data room', '2026-11-09T00:00:00Z')`).run();
    db.prepare(`UPDATE messages SET content='Added 34.120.11.4 and 35.201.9.8 to the dev MongoDB allowlist' WHERE id='m3'`).run();
    expect(ix.syncChats()).toBe(2);
    expect(store.bm25("35.201.9.8").length).toBe(1);
    db.prepare(`DELETE FROM chats WHERE id='c2'`).run();
    ix.syncChats();
    expect(store.bm25("35.201.9.8")).toEqual([]);
    expect((await ix.embedPending(10)).embedded).toBe(2);
    expect(store.stats().embedded).toBe(2);
    db.close();
    store.close();
  });

  test("a streaming turn is picked up once it completes", () => {
    const dir = tmp();
    const db = chatsDb(dir, [["m1", "c1", "user", "What did we decide about pricing?"]]);
    db.prepare(`INSERT INTO messages(id, chat_id, role, content, timestamp, incomplete) VALUES ('m2','c1','assistant','Pro moves to $20 per',  '2026-11-05T00:00:00Z', 1)`).run();
    const store = ContextStore.open(path.join(dir, "i.db"));
    const ix = new ContextIndexer({ store, chatsDb: path.join(dir, "chats.db"), documentsDir: null, embedder: async () => null, canRun: () => true });
    expect(ix.syncChats()).toBe(1);
    db.prepare(`UPDATE messages SET content='Pro moves to $20 per seat in January', incomplete=0 WHERE id='m2'`).run();
    expect(ix.syncChats()).toBe(1);
    expect(store.bm25("january").length).toBe(1);
    db.close();
    store.close();
  });

  test("documents: changed content.md re-indexed, removed ones dropped; paused device embeds nothing", async () => {
    const dir = tmp();
    const docs = path.join(dir, "documents");
    mkdirSync(path.join(docs, "moat"), { recursive: true });
    writeFileSync(path.join(docs, "moat", "content.md"), "# Moat\nTokens and traces");
    const store = ContextStore.open(path.join(dir, "i.db"));
    let busy = true;
    const ix = new ContextIndexer({ store, chatsDb: null, documentsDir: docs, embedder: async () => model, canRun: () => !busy });
    expect(ix.syncDocuments()).toBe(1);
    expect(ix.syncDocuments()).toBe(0);
    writeFileSync(path.join(docs, "moat", "content.md"), "# Moat\nTokens, traces and the agency channel");
    utimesSync(path.join(docs, "moat", "content.md"), new Date(), new Date(Date.now() + 5_000));
    expect(ix.syncDocuments()).toBe(1);
    expect(await ix.embedPending()).toEqual({ embedded: 0, skipped: "device busy" });
    busy = false;
    expect((await ix.embedPending()).embedded).toBe(1);
    rmSync(path.join(docs, "moat"), { recursive: true });
    ix.syncDocuments();
    expect(store.stats().units).toBe(0);
    store.close();
  });

  test("runtime end to end: sync, embed in the background, search with the context instruction", async () => {
    const dir = tmp();
    chatsDb(dir, [["m1", "c1", "user", "Samir's fund, Caravela Capital, passed on the round"], ["m2", "c1", "assistant", "Updated the pricing page copy"]]).close();
    const seen: Array<string | undefined> = [];
    const rt = new ContextSearchRuntime({
      dataDir: dir, chatsDb: path.join(dir, "chats.db"), documentsDir: null, canRun: () => true,
      model: async () => ({ embedQuery: async (t: string, i?: string) => { seen.push(i); return vec(t); }, embedDocuments: model.embedDocuments }),
    });
    rt.sync(true);
    for (let i = 0; i < 40 && rt.store.stats().embedded < 2; i++) await new Promise((r) => setTimeout(r, 25));
    expect(rt.info()).toMatchObject({ units: 2, embedded: 2 });
    const r = await rt.search("which VC dropped out", { k: 1 });
    expect(r.hits[0]!.ref).toBe("m1");
    expect(seen[0]).toMatch(/past work/);
    rt.close();
  });

  test("off in tests unless asked for", () => {
    expect(contextSearchEnabled({ VITEST: "true" } as NodeJS.ProcessEnv)).toBe(false);
    expect(contextSearchEnabled({ VITEST: "true", PAPR_CONTEXT_SEARCH: "1" } as NodeJS.ProcessEnv)).toBe(true);
    expect(contextSearchEnabled({ PAPR_CONTEXT_SEARCH: "0" } as NodeJS.ProcessEnv)).toBe(false);
    expect(contextSearchEnabled({} as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe("routing + the code search query", () => {
  const NS = "/Users/u/Papr/orgs/O1/namespaces/N1";
  test("chat export greps get earlier-context search; code greps are unchanged", () => {
    expect(detectPaprChatGrepCommand(`grep -n -i "coreml" "${NS}/Chats/Update Samir Status.txt"`)).toEqual({ pattern: "coreml", path: `"${NS}/Chats/Update Samir Status.txt"` });
    expect(detectPaprChatGrepCommand(`grep -rn "investor" ${NS}/Chats/`)?.pattern).toBe("investor");
    expect(detectPaprChatGrepCommand(`grep -rn "x" ~/notes/`)).toBeNull();
    expect(detectPaprGrepCommand(`grep -rn "investor" ${NS}/Chats/`)).toBeNull();
    expect(detectPaprContextGrepCommand(`grep -rn "moat" ${NS}/documents/`)).not.toBeNull();
  });

  test("the code search embeds pattern words + the user's request", () => {
    expect(patternWords("copyAppFiles|cloneAppFiles")).toBe("copyAppFiles cloneAppFiles");
    expect(codeSearchQuery("lead\\b", "Why do leads show up twice in the CRM app?")).toBe("lead\nWhy do leads show up twice in the CRM app?");
    expect(codeSearchQuery("lead\\b", undefined)).toBe("lead");
    expect(codeSearchQuery("x", "a".repeat(2000)).length).toBeLessThan(1300);
    expect(codeSearchQuery("lead", "Why?", { PAPR_CODE_EMBED_QUERY: "pattern" } as NodeJS.ProcessEnv)).toBe("lead");
  });
});
