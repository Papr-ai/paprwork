/**
 * Plain folders outside the Papr Work folder: opt-in consent, text-like files only, indexed as documents,
 * searched with the same keyword (+ dense + Jev) step as documents/ and chats, scoped to the folder.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { afterEach, describe, expect, test } from "vitest";
import { FolderConsentStore, folderForGrep, listFolderFiles, MAX_FOLDER_FILE_BYTES } from "../../src/core/tools/contextSearch/folders.js";
import { ContextIndexer } from "../../src/core/tools/contextSearch/indexer.js";
import { searchContext } from "../../src/core/tools/contextSearch/search.js";
import { ContextStore } from "../../src/core/tools/contextSearch/store.js";

const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(path.join(tmpdir(), "folderctx-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function put(root: string, files: Record<string, string>): void {
  for (const [p, t] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); writeFileSync(path.join(root, p), t); }
}

describe("consent", () => {
  test("allow / deny / nearest folder wins, persisted", () => {
    const data = tmp(), notes = tmp();
    mkdirSync(path.join(notes, "private"));
    const s = new FolderConsentStore(data);
    expect(s.folderFor(notes)).toBeUndefined();
    s.set(notes, true);
    expect(new FolderConsentStore(data).folderFor(path.join(notes, "a.md"))).toBeTruthy();
    s.set(path.join(notes, "private"), false);
    expect(s.folderFor(path.join(notes, "private", "x.md"))).toBeUndefined();
    expect(s.folderFor(path.join(notes, "other.md"))).toBeTruthy();
  });
  test("grep target resolves against cwd; unknown or missing folders give nothing", () => {
    const data = tmp(), notes = tmp();
    mkdirSync(path.join(notes, "sub"));
    new FolderConsentStore(data).set(notes, true);
    expect(folderForGrep(data, "sub", notes)).toBeTruthy();
    expect(folderForGrep(data, path.join(notes, "sub"))).toBeTruthy();
    expect(folderForGrep(data, "nope", notes)).toBeUndefined();
    expect(folderForGrep(data, tmp())).toBeUndefined();
  });
});

describe("listing", () => {
  test("text-like files only; no dot dirs, secrets, node_modules, huge files", () => {
    const root = tmp();
    put(root, {
      "a.md": "# A\nhello", "b.txt": "text", "c.docx": "PK", "pic.png": "x", "code.ts": "x",
      ".hidden/x.md": "x", "node_modules/p/readme.md": "x", "secrets-notes.md": "x", ".env.md": "x",
      "huge.md": "x".repeat(MAX_FOLDER_FILE_BYTES + 1), "~$lock.docx": "x", "deep/dir/d.markdown": "# D",
    });
    expect(listFolderFiles(root).map((f) => f.rel).sort()).toEqual(["a.md", "b.txt", "c.docx", "deep/dir/d.markdown"]);
  });
});

describe("index + search", () => {
  test("indexes folder files as docs, search is scoped to the folder, removals and edits are followed", async () => {
    const root = tmp(), store = ContextStore.open(path.join(tmp(), "index.db"));
    put(root, {
      "contracts/acme.md": "# Acme MSA\nTermination for convenience requires ninety days written notice.\n",
      "contracts/beta.txt": "Beta NDA. Governing law is Delaware.",
      "notes/ideas.md": "# Ideas\nTry ninety day pilots.\n",
    });
    const ix = new ContextIndexer({ store, chatsDb: null, documentsDir: null, folders: () => [root], embedder: async () => null, canRun: () => false });
    expect(await ix.syncFolders()).toBe(3);
    expect(await ix.syncFolders()).toBe(0);
    const prefix = `${path.basename(root)}/contracts/`;
    const r = await searchContext("ninety days notice termination", { store }, { kind: "doc", titlePrefix: prefix, k: 5 });
    expect(r.hits.map((h) => h.title)).toEqual([`${prefix}acme.md`]);
    expect(r.hits[0]!.text).toContain("ninety days");
    // edit + delete
    writeFileSync(path.join(root, "contracts/acme.md"), "# Acme MSA\nNow sixty days.\n");
    rmSync(path.join(root, "contracts/beta.txt"));
    expect(await ix.syncFolders()).toBe(1);
    const after = await searchContext("Delaware", { store }, { kind: "doc", titlePrefix: prefix });
    expect(after.hits).toEqual([]);
    expect((await searchContext("sixty", { store }, { kind: "doc", titlePrefix: prefix })).hits).toHaveLength(1);
    // consent revoked: folder no longer listed -> its documents leave the index
    const off = new ContextIndexer({ store, chatsDb: null, documentsDir: null, folders: () => [], embedder: async () => null, canRun: () => false });
    await off.syncFolders();
    expect((await searchContext("sixty", { store }, { kind: "doc", titlePrefix: prefix })).hits).toEqual([]);
    store.close();
  });
});
