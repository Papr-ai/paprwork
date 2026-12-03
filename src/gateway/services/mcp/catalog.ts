/**
 * Which Papr apps a signed-in Claude user can open as cards.
 *
 *   1. memory: apps the caller can read (own private + team + public), across workspaces
 *   2. per app: dist/cards/cards.json through the host's app-file route, as the caller
 *      (so access is checked twice, by the same rules as apps.papr.ai)
 *      only for apps published before memory stored capabilities; newer ones come with
 *      their cards, actions and jobs in step 1 (one call, no repo reads)
 *   3. list every app; the ones with cards also get card tools
 *
 * Cached per user for a minute: Claude calls tools/list often, and per-app tools only
 * change when someone publishes.
 */
import type { McpCaller } from "./auth.js";
import { createHash } from "node:crypto";
import { gcsCacheGet, gcsCachePut } from "../appRuntime/gcsSharedCache.js";
import type { CardsManifest, CardsManifestView } from "./cardBuild.js";

export interface AccessibleApp {
  appId: string;
  namespaceId: string;
  slug: string;
  name?: string;
  description?: string;
  author?: string;
  /** Who published it; equal to the caller's userId means "built by you". */
  publisherUserId?: string;
  updatedAt?: string;
  /** Monochrome SVG markup from the app's metadata, when the memory server sends it. */
  icon?: string;
  /** Card views, stored by memory at publish. Undefined = older publish: fetch cards.json. */
  cards?: CardsManifest | null;
  /** Backend actions and jobs, stored by memory at publish. */
  actions?: Array<{ name: string; description?: string; effect?: string }>;
  jobs?: Array<{ id: string; name: string; needsDesktop?: boolean }>;
  /** A public Community app outside the user's workspaces (scope community/all). */
  community?: boolean;
}

export interface ClaudeApp extends AccessibleApp {
  /** Empty views when the app has no Claude cards (it still lists, with its actions/jobs). */
  cards: CardsManifest;
}

const NO_CARDS: CardsManifest = { version: 1, views: {} };
export const hasCards = (a: ClaudeApp): boolean => Object.keys(a.cards.views).length > 0;

export interface CatalogDeps {
  listAccessibleApps(caller: McpCaller): Promise<AccessibleApp[]>;
  loadCardsManifest(caller: McpCaller, ref: { namespaceId: string; slug: string }): Promise<unknown | null>;
  /** Public Community apps (memory decides which). Only fetched when Claude asks for scope community/all. */
  listCommunityApps?(caller: McpCaller): Promise<AccessibleApp[]>;
}

export interface CatalogOptions {
  /** Apps whose cards.json is checked, most recently published first. */
  maxApps?: number;
  concurrency?: number;
  ttlMs?: number;
  /** How long a stale catalog is still served while a refresh runs. */
  staleMs?: number;
  /** Per-app cards.json budget; a slow app is skipped, never waited on. */
  manifestTimeoutMs?: number;
  now?: () => number;
}

const VIEW_NAME = /^[a-z][a-z0-9-]{0,40}$/;
const KINDS = new Set(["status", "action", "approval"]);

/** Defensive parse: cards.json is app-repo content, so treat it as untrusted. */
export function parseCardsManifest(raw: unknown): CardsManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { version?: unknown; summary?: unknown; whenToUse?: unknown; examples?: unknown; views?: unknown; app?: unknown };
  const list = (x: unknown, n: number): string[] | undefined => {
    if (!Array.isArray(x)) return undefined;
    const out = x.filter((e): e is string => typeof e === "string" && !!e.trim()).map((e) => e.trim().slice(0, 120)).slice(0, n);
    return out.length ? out : undefined;
  };
  if (r.version !== 1 || !r.views || typeof r.views !== "object") return null;
  const views: Record<string, CardsManifestView> = {};
  for (const [name, v] of Object.entries(r.views as Record<string, unknown>)) {
    if (!VIEW_NAME.test(name) || !v || typeof v !== "object") continue;
    const view = v as Partial<CardsManifestView>;
    if (view.file !== `${name}.html`) continue;
    if (view.kind !== undefined && !KINDS.has(view.kind)) continue;
    const str = (x: unknown, max: number): string | undefined =>
      typeof x === "string" && x.trim() ? x.trim().slice(0, max) : undefined;
    views[name] = {
      file: view.file,
      bytes: typeof view.bytes === "number" ? view.bytes : 0,
      ...(view.kind ? { kind: view.kind } : {}),
      ...(view.entry ? { entry: str(view.entry, 200) } : {}),
      ...(str(view.from, 64) ? { from: str(view.from, 64) } : {}),
      ...(str(view.action, 64) ? { action: str(view.action, 64) } : {}),
      ...(str(view.title, 80) ? { title: str(view.title, 80) } : {}),
      ...(str(view.description, 300) ? { description: str(view.description, 300) } : {}),
      ...(str(view.whenToUse, 280) ? { whenToUse: str(view.whenToUse, 280) } : {}),
      ...(list(view.examples, 4) ? { examples: list(view.examples, 4) } : {}),
      ...(view.actionSpec && typeof view.actionSpec === "object" ? { actionSpec: view.actionSpec } : {}),
    };
  }
  const a = r.app as { file?: unknown; bytes?: unknown } | undefined;
  const app = a && typeof a === "object" && a.file === "app.html" ? { file: "app.html", bytes: typeof a.bytes === "number" ? a.bytes : 0 } : undefined;
  if (Object.keys(views).length === 0 && !app) return null;
  const summary = typeof r.summary === "string" && r.summary.trim() ? r.summary.trim().slice(0, 300) : undefined;
  const whenToUse = typeof r.whenToUse === "string" && r.whenToUse.trim() ? r.whenToUse.trim().slice(0, 280) : undefined;
  const examples = list(r.examples, 6);
  return { version: 1, ...(summary ? { summary } : {}), ...(whenToUse ? { whenToUse } : {}), ...(examples ? { examples } : {}), ...(app ? { app } : {}), views };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const cache = new Map<string, { at: number; apps: ClaudeApp[] }>();
const MAX_CACHED_USERS = 2000;

/**
 * cards.json per published version ("ns/slug@updatedAt" → manifest or null). Only answers
 * (incl. "no cards") are kept, never errors/timeouts. Each user's list is already access-
 * filtered by memory, so sharing this across users reveals nothing; it turns every rebuild
 * after the first into lookups for changed apps only (the cold build hit memory's 120/min limit).
 */
const manifests = new Map<string, CardsManifest | null>();
const MAX_MANIFESTS = 20_000;

export function clearCatalogCache(): void {
  cache.clear();
  inflight.clear();
  manifests.clear();
  restored = null;
  userRestore.clear();
}

/**
 * The memo survives restarts/deploys in the host's GCS cache bucket, so the first Claude
 * connect after a deploy is fast too (a cold build is ~40s and Claude stops waiting at ~7s).
 */
const MEMO_KEY = "mcp/cards-manifests-v1.json";
let restored: Promise<void> | null = null;
function restoreMemo(): Promise<void> {
  restored ??= withTimeout(gcsCacheGet(MEMO_KEY), 3_000)
    .then((f) => {
      if (!f) return;
      for (const [k, v] of Object.entries(JSON.parse(f.content) as Record<string, unknown>)) {
        if (!manifests.has(k)) manifests.set(k, v === null ? null : parseCardsManifest(v));
      }
      console.log(`[mcp] restored ${manifests.size} card manifests from cache`);
    })
    .catch(() => undefined);
  return restored;
}
function saveMemo(): void {
  gcsCachePut(MEMO_KEY, { content: JSON.stringify(Object.fromEntries(manifests)), contentType: "application/json" }, Date.now() + 365 * 86_400_000);
}

const inflight = new Map<string, Promise<ClaudeApp[]>>();

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Each user's last catalog also lives in GCS: after a deploy/restart tools/list answers
 * with it right away (stale-while-revalidate) instead of an empty list while a ~45s build runs.
 */
const userKey = (userId: string) => `mcp/catalog-v1/${createHash("sha256").update(userId).digest("hex").slice(0, 32)}.json`;
const userRestore = new Map<string, Promise<void>>();
function restoreUserCatalog(userId: string): Promise<void> {
  let p = userRestore.get(userId);
  if (!p) {
    p = withTimeout(gcsCacheGet(userKey(userId)), 2_000)
      .then((f) => {
        if (!f || cache.has(userId)) return;
        const saved = JSON.parse(f.content) as { at: number; apps: ClaudeApp[] };
        if (Array.isArray(saved.apps)) cache.set(userId, { at: Number(saved.at) || 0, apps: saved.apps });
        console.log(`[mcp] restored catalog for user (${saved.apps?.length ?? 0} apps)`);
      })
      .catch(() => undefined);
    userRestore.set(userId, p);
  }
  return p;
}

/** One build per user at a time: Claude retries fast, and piled-up builds hit memory rate limits. */
export async function loadClaudeCatalog(caller: McpCaller, deps: CatalogDeps, opts: CatalogOptions = {}): Promise<ClaudeApp[]> {
  if (!cache.has(caller.userId)) await restoreUserCatalog(caller.userId);
  return loadClaudeCatalogNow(caller, deps, opts);
}

function loadClaudeCatalogNow(caller: McpCaller, deps: CatalogDeps, opts: CatalogOptions): Promise<ClaudeApp[]> {
  const now = opts.now ?? Date.now;
  const hit = cache.get(caller.userId);
  const age = hit ? now() - hit.at : Infinity;
  if (hit && age < (opts.ttlMs ?? 5 * 60_000)) return Promise.resolve(hit.apps);
  let running = inflight.get(caller.userId);
  if (!running) {
    const started = Date.now();
    running = buildCatalog(caller, deps, opts)
      .then((apps) => {
        console.log(`[mcp] app catalog ready: ${apps.length} apps (${apps.filter(hasCards).length} with cards) in ${Date.now() - started}ms`);
        return apps;
      })
      .finally(() => inflight.delete(caller.userId));
    inflight.set(caller.userId, running);
  }
  // Stale-while-revalidate: a day-old list beats an empty one; the refresh runs behind it.
  if (hit && age < (opts.staleMs ?? 24 * 60 * 60_000)) {
    running.catch(() => undefined);
    return Promise.resolve(hit.apps);
  }
  return running;
}

/**
 * Catalog for a live request, never slower than budgetMs. If the build is still running,
 * answer with the last catalog (or none) and let it finish in the background for next time.
 */
export async function loadClaudeCatalogWithin(
  caller: McpCaller,
  deps: CatalogDeps,
  budgetMs: number,
  opts: CatalogOptions = {},
): Promise<{ apps: ClaudeApp[]; complete: boolean }> {
  const p = loadClaudeCatalog(caller, deps, opts);
  try {
    return { apps: await withTimeout(p, budgetMs), complete: true };
  } catch (err) {
    p.catch(() => undefined);
    if (!(err instanceof Error) || !err.message.startsWith("timed out")) throw err;
    return { apps: cache.get(caller.userId)?.apps ?? [], complete: false };
  }
}

async function buildCatalog(caller: McpCaller, deps: CatalogDeps, opts: CatalogOptions): Promise<ClaudeApp[]> {
  const now = opts.now ?? Date.now;
  const accessible = (await deps.listAccessibleApps(caller))
    .filter((a) => a.namespaceId && a.slug)
    .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
    .slice(0, opts.maxApps ?? 50);

  const manifestMs = opts.manifestTimeoutMs ?? 5_000;
  await restoreMemo();
  // Last cards we knew per app: a failed fetch (GitHub rate limit, timeout) keeps them
  // instead of dropping the app — a republish changes updatedAt and forces a refetch.
  const known = new Map<string, CardsManifest>();
  for (const [k, v] of manifests) if (v) known.set(k.slice(0, k.lastIndexOf("@")), v);
  for (const a of cache.get(caller.userId)?.apps ?? []) known.set(`${a.namespaceId}/${a.slug}`, a.cards);
  let learned = false;
  const loaded = await mapLimit(accessible, opts.concurrency ?? 4, async (app): Promise<ClaudeApp> => {
    // Published with capabilities: memory already sent the cards (null = none). No repo read.
    if (app.cards !== undefined) return { ...app, cards: app.cards ?? NO_CARDS };
    const key = app.updatedAt ? `${app.namespaceId}/${app.slug}@${app.updatedAt}` : "";
    try {
      let cards = key ? manifests.get(key) : undefined;
      if (cards === undefined) {
        cards = parseCardsManifest(await withTimeout(deps.loadCardsManifest(caller, app), manifestMs));
        if (key) {
          if (manifests.size >= MAX_MANIFESTS) manifests.delete(manifests.keys().next().value as string);
          manifests.set(key, cards);
          learned = true;
        }
      }
      return { ...app, cards: cards ?? NO_CARDS };
    } catch {
      // One broken, slow or forbidden app never hides the rest; a transient failure keeps its last cards.
      const last = known.get(`${app.namespaceId}/${app.slug}`);
      return { ...app, cards: last ?? NO_CARDS };
    }
  });
  // Every app the user can open is listed, cards or not (users asked "where are my apps?").
  const apps = loaded;
  if (learned) saveMemo();

  if (cache.size >= MAX_CACHED_USERS) cache.delete(cache.keys().next().value as string);
  cache.set(caller.userId, { at: now(), apps });
  gcsCachePut(userKey(caller.userId), { content: JSON.stringify({ at: now(), apps }), contentType: "application/json" }, Date.now() + 365 * 86_400_000);
  return apps;
}

/** memory: GET /v1/cloud/apps/accessible (all workspaces, as the caller). */
export type AppScope = "mine" | "community" | "all";

export function memoryAccessibleApps(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  scope: AppScope = "mine",
): CatalogDeps["listAccessibleApps"] {
  return async (caller) => {
    const q = scope === "mine" ? "" : `?scope=${scope}`;
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, "")}/v1/cloud/apps/accessible${q}`, {
      headers: { accept: "application/json", "X-Session-Token": caller.sessionToken },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Papr app list unavailable (HTTP ${res.status})`);
    const data = (await res.json()) as { apps?: Array<Record<string, unknown>> };
    return (data.apps ?? []).map((a) => ({
      appId: String(a.appId ?? ""),
      namespaceId: String(a.namespaceId ?? ""),
      slug: String(a.slug ?? ""),
      name: typeof a.name === "string" ? a.name : undefined,
      description: typeof a.description === "string" ? a.description : undefined,
      author: typeof a.author === "string" ? a.author : undefined,
      publisherUserId: typeof a.publisherUserId === "string" && a.publisherUserId ? a.publisherUserId : undefined,
      updatedAt: typeof a.updatedAt === "string" ? a.updatedAt : undefined,
      icon: typeof a.icon === "string" && /^\s*<svg[\s>]/i.test(a.icon) && a.icon.length < 8_000 ? withSvgNs(a.icon) : undefined,
      ...capabilitiesOf(a.capabilities),
      ...(a.catalogScope === "community" ? { community: true } : {}),
    }));
  };
}

/** A memory row as a ClaudeApp (no cards.json fetch: Community rows carry their capabilities). */
export function asClaudeApp(a: AccessibleApp): ClaudeApp {
  return { ...a, cards: a.cards ?? NO_CARDS };
}

/** memory's stored capabilities → cards (null = published without cards), actions, jobs. */
export function capabilitiesOf(raw: unknown): Pick<AccessibleApp, "cards" | "actions" | "jobs"> {
  if (!raw || typeof raw !== "object" || (raw as { version?: unknown }).version !== 1) return {};
  const c = raw as { cards?: unknown; actions?: unknown; jobs?: unknown; summary?: unknown; whenToUse?: unknown; examples?: unknown };
  const cards = c.cards ? parseCardsManifest({ summary: c.summary, whenToUse: c.whenToUse, examples: c.examples, ...(c.cards as object) }) : null;
  const str = (x: unknown): string | undefined => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  const actions = Array.isArray(c.actions)
    ? c.actions.flatMap((a: Record<string, unknown>) => (str(a?.name) ? [{ name: str(a.name)!, ...(str(a.description) ? { description: str(a.description) } : {}), ...(str(a.effect) ? { effect: str(a.effect) } : {}) }] : [])).slice(0, 40)
    : [];
  const jobs = Array.isArray(c.jobs)
    ? c.jobs.flatMap((j: Record<string, unknown>) => (str(j?.id) ? [{ id: str(j.id)!, name: str(j.name) ?? str(j.id)!, ...(j.needsDesktop === true ? { needsDesktop: true } : {}) }] : [])).slice(0, 40)
    : [];
  return { cards, ...(actions.length ? { actions } : {}), ...(jobs.length ? { jobs } : {}) };
}

/**
 * Cards render the icon as <img src="data:image/svg+xml,...">. As a standalone image an SVG
 * needs xmlns, or the browser shows a broken image (inline <svg> in HTML works without it,
 * which is why the same icon looks fine in Papr). Many app icons omit it.
 */
export function withSvgNs(svg: string): string {
  return /<svg\b[^>]*\bxmlns\s*=/i.test(svg) ? svg : svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}
