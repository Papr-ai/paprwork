/**
 * Earlier-context search on this device: one ContextStore per workspace (data/context-search/index.db), fed by
 * ContextIndexer from chats.db + documents/, searched by searchContext (BM25 + 0.6B + Jev, whole message).
 *
 * Shares the code index's model process (CodeEmbedRuntime.embedder()): one model in memory, one set of pause rules.
 * Starts lazily on the first search or a few seconds after the code runtime is up. PAPR_CONTEXT_SEARCH=0 turns it off.
 */
import * as fs from "fs";
import * as path from "path";
import { ContextIndexer } from "./indexer.js";
import { CONTEXT_QUERY_INSTRUCTION, searchContext, type ContextSearchResult, type JevRerankCall } from "./search.js";
import { ContextStore } from "./store.js";
import { FolderConsentStore, foldersEnabled } from "./folders.js";

export const SYNC_EVERY_MS = 60_000;
export const TICK_MS = 250;

export function contextSearchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PAPR_CONTEXT_SEARCH === "0" || env.PAPR_CODE_EMBED === "0") return false;
  // Tests never open the real chats.db unless they ask for it.
  return !env.VITEST || env.PAPR_CONTEXT_SEARCH === "1";
}

interface Model {
  embedQuery(text: string, instruction?: string): Promise<Float32Array>;
  embedDocuments(texts: string[]): Promise<Float32Array[]>;
}

export interface ContextRuntimeDeps {
  dataDir: string;
  chatsDb: string | null;
  documentsDir: string | null;
  /** Allowed plain folders outside the Papr folder (folders.ts). */
  folders?: () => string[];
  /** The shared model, or null while it is loading / unavailable on this device. */
  model: () => Promise<Model | null>;
  canRun: () => boolean;
  jev?: JevRerankCall | null;
}

export class ContextSearchRuntime {
  readonly store: ContextStore;
  readonly indexer: ContextIndexer;
  private syncedAt = 0;
  private loop: NodeJS.Timeout | null = null;
  private closed = false;
  status = "starting";

  constructor(private readonly d: ContextRuntimeDeps) {
    const dir = path.join(d.dataDir, "context-search");
    fs.mkdirSync(dir, { recursive: true });
    this.store = ContextStore.open(path.join(dir, "index.db"));
    this.indexer = new ContextIndexer({ store: this.store, chatsDb: d.chatsDb, documentsDir: d.documentsDir, folders: d.folders, embedder: d.model, canRun: d.canRun });
  }

  /** Pick up new chat messages / documents (at most every SYNC_EVERY_MS unless forced). Never throws. */
  sync(force = false): void {
    if (this.closed || (!force && Date.now() - this.syncedAt < SYNC_EVERY_MS)) return;
    this.syncedAt = Date.now();
    try {
      const c = this.indexer.syncChats();
      const dcs = this.indexer.syncDocuments();
      this.status = `synced (${c} messages, ${dcs} documents changed)`;
    } catch (e) {
      this.status = `sync failed: ${(e as Error)?.message ?? e}`;
    }
    void this.indexer.syncFolders().then((f) => { if (f) this.status += `, ${f} folder files changed`; this.kick(); }).catch(() => undefined);
    this.kick();
  }

  /** Background embedding loop: newest windows first, pauses with the device. */
  kick(): void {
    if (this.loop || this.closed) return;
    const tick = async () => {
      this.loop = null;
      if (this.closed) return;
      const r = await this.indexer.embedPending().catch(() => ({ embedded: 0, skipped: "error" }));
      if (r.embedded > 0) this.loop = setTimeout(tick, TICK_MS);
      else if (r.skipped) this.loop = setTimeout(tick, r.skipped === "device busy" ? 30_000 : 5_000);
      this.loop?.unref?.();
    };
    this.loop = setTimeout(tick, 0);
    this.loop.unref?.();
  }

  async search(query: string, opts: { k?: number; jev?: boolean; kind?: "chat" | "doc"; chatId?: string; titlePrefix?: string; embedBudgetMs?: number } = {}): Promise<ContextSearchResult> {
    this.sync();
    const budget = opts.embedBudgetMs ?? 1_500;
    const embedQuery = async (text: string) => {
      const m = await Promise.race([this.d.model(), new Promise<null>((r) => setTimeout(() => r(null), budget).unref?.())]);
      if (!m) return null;
      return Promise.race([m.embedQuery(text, CONTEXT_QUERY_INSTRUCTION), new Promise<null>((r) => setTimeout(() => r(null), budget).unref?.())]);
    };
    return searchContext(query, { store: this.store, embedQuery, jev: this.d.jev ?? null }, opts);
  }

  info() {
    return { status: this.status, ...this.store.stats(), syncedAt: this.syncedAt ? new Date(this.syncedAt).toISOString() : null };
  }

  close(): void {
    this.closed = true;
    if (this.loop) clearTimeout(this.loop);
    this.store.close();
  }
}

let shared: Promise<ContextSearchRuntime | null> | null = null;

/** Gateway Jev caller (Papr proxy when signed in, TypeSafe key otherwise). */
const gatewayJev: JevRerankCall = async ({ state, questions, timeoutMs }) => {
  const { evaluateJevWithAuth } = await import("../jevAuth.js");
  return evaluateJevWithAuth({ state, questions, timeoutMs });
};

/** The workspace's context runtime (null when off or the code runtime is unavailable). Never throws. */
export function getContextSearchRuntime(): Promise<ContextSearchRuntime | null> {
  if (!contextSearchEnabled()) return Promise.resolve(null);
  if (!shared) {
    shared = (async () => {
      try {
        const [{ getCodeEmbedRuntime }, roots, ws] = await Promise.all([
          import("../codeEmbed/runtime.js"),
          import("../../utils/paprRoot.js"),
          import("../../utils/paprWorkspace.js"),
        ]);
        const code = await getCodeEmbedRuntime();
        const jevOn = process.env.PAPR_CONTEXT_SEARCH_JEV !== "0";
        const rt = new ContextSearchRuntime({
          dataDir: process.env.PAPR_CODE_EMBED_DATA_DIR || roots.getPaprDataDir(),
          chatsDb: path.join(ws.resolvePaprUserDataPath(), "chats.db"),
          documentsDir: roots.getPaprDocumentsDir(),
          folders: () => (foldersEnabled() ? new FolderConsentStore(process.env.PAPR_CODE_EMBED_DATA_DIR || roots.getPaprDataDir()).read().allowed : []),
          model: async () => (code && code.tier === "local" ? code.embedder() : null),
          canRun: () => !!code && code.mayIndexNow(),
          jev: jevOn ? gatewayJev : null,
        });
        rt.sync(true);
        return rt;
      } catch (e) {
        console.warn("[contextSearch] disabled:", (e as Error)?.message ?? e);
        return null;
      }
    })();
  }
  return shared;
}

/** Only if already running (never starts one). */
export function runningContextSearchRuntime(): Promise<ContextSearchRuntime | null> {
  return shared ? shared.catch(() => null) : Promise.resolve(null);
}

export async function resetContextSearchRuntime(): Promise<void> {
  const rt = await shared?.catch(() => null);
  shared = null;
  rt?.close();
}
