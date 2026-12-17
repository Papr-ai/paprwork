/**
 * In-process caches for Cloud App Host — cuts repeated memory/GitHub hops per page load.
 */

import { createHash } from "node:crypto";
import type { AppDataSourcesFile } from "../appDataSources.js";
import type {
  AppAccessContext,
  AppPublishResolver,
  AppRuntimeRouteAuth,
  AppRuntimeRepoCredentials,
} from "./types.js";
import { fetchRuntimeRepoFile, fetchRuntimeRepoCredentials } from "./memoryRuntimeClient.js";
import { isDirectGithubRepoFetchEnabled } from "./cloudAppHostDirectGithub.js";
import { isAppRepoRootPath } from "../cloudSync/cloudGitClone.js";
import {
  fetchGithubBranchHead,
  fetchGithubCommitTree,
  fetchGithubRepoTextFile,
  GithubRateLimitError,
  repoCredentialsCacheTtlMs,
} from "./githubAppRepoClient.js";
import { fileVersionFromBlobSha, revisionFromTree } from "../cloudSync/treeRevision.js";
import {
  gcsCacheDeleteByApp,
  gcsCacheDeleteByNamespace,
  gcsCacheGet,
  gcsCachePut,
  isGcsSharedCacheEnabled,
} from "./gcsSharedCache.js";
import { gcsDeploySnapshotGet, gcsDeploySnapshotDeleteByApp } from "./gcsDeploySnapshot.js";
import {
  invalidateBackendArtifactCacheForNamespace,
  invalidateBackendArtifactCacheForPublishedApp,
} from "./backendArtifactCache.js";
import {
  invalidateDbTokenCacheForNamespace,
  invalidateDbTokenCacheForPublishedApp,
} from "./dbTokenRuntimeCache.js";
import {
  isMiniAppTypeScriptFile,
  transpileMiniAppTypeScript,
  type MiniAppTranspileResult,
} from "../../utils/miniAppTranspile.js";

import {
  CLOUD_REPO_HEAD_RELATIVE_PATH,
  parseCloudRepoHeadContent,
} from "../cloudSync/cloudRepoHeadMarker.js";
import {
  PAPR_APP_CLOUD_REVISION_PATH,
  parseAppCloudRevisionContent,
} from "../cloudSync/cloudAppRevisionMarker.js";
import {
  PAPR_APP_META_RELATIVE_PATH,
  parseCloudAppMetaRevision,
} from "../cloudSync/cloudAppMeta.js";

/**
 * Repo files: stale-while-revalidate for repeat viewers. Cache keys include the
 * per-app revision marker (`.papr-cloud-revision`, dist bundle hash) so syncing
 * one app does not bust caches for other apps in the same git repo. Legacy apps
 * without the marker fall back to repo-wide `data/cloud-repo-head.txt`.
 * Browser hard reload bypasses SWR via shouldBypassRepoFileCache().
 * Normal F5 does not — revision markers bust caches after Sync now.
 */
const REPO_FILE_FRESH_MS = 600_000;
const REPO_FILE_STALE_MS = 86_400_000;
/** Revision marker rarely changes mid-session; longer TTL cuts memory hops on burst loads. */
const REPO_REVISION_TTL_MS = 60_000;
/** Publish/link permissions rarely change mid-session; bust on revision notify. */
const ACCESS_TTL_MS = 30 * 60 * 1000;
const TRANSPILE_TTL_MS = 3_600_000;

interface TimedEntry<T> {
  value: T;
  expiresAt: number;
}

interface SwrEntry<T> {
  value: T;
  freshUntil: number;
  staleUntil: number;
  revalidating?: boolean;
}

const repoFileCache = new Map<string, SwrEntry<{ content: string; contentType: string } | null>>();
const repoRevisionCache = new Map<string, TimedEntry<string>>();
const revisionInflight = new Map<string, Promise<string>>();
const accessCache = new Map<string, TimedEntry<AppAccessContext | null>>();
const repoCredentialsCache = new Map<string, TimedEntry<AppRuntimeRepoCredentials>>();
const transpileCache = new Map<string, TimedEntry<MiniAppTranspileResult>>();
/**
 * Commit SHA each app's files are read at (per namespace:slug). Set from the
 * publish notify (instant switch-over) or resolved from the GitHub API; reading
 * by SHA avoids the ~5 min raw.githubusercontent.com branch cache (spike S5).
 */
const repoRefCache = new Map<string, TimedEntry<string>>();
/**
 * Commit pinned by the latest publish/commit notify. Wins over origin resolution
 * (incl. bypass refreshes and the deploy-snapshot warm, which runs without reader
 * credentials and would otherwise resolve "0" and overwrite the pin).
 */
const pinnedCommitCache = new Map<string, TimedEntry<string>>();
/**
 * Short on purpose: after it expires the head lookup runs again, and if that
 * fails the pinned commit is still the last known one (headLastKnown), so a
 * short pin never rolls back. 10 min used to hide later commits from other paths.
 */
const PINNED_COMMIT_TTL_MS = 60_000;
/**
 * The publish notify reaches one Cloud Run instance. The pin is also written to
 * the shared bucket so the other instances pick up the new commit when their
 * own head lookup fails (it 403s from Cloud Run) instead of serving the old one.
 */
const SHARED_PIN_TTL_MS = 24 * 60 * 60 * 1000;
const SHARED_PIN_READ_TTL_MS = 15_000;
const sharedPinReadCache = new Map<string, TimedEntry<{ sha: string; at: number } | null>>();

/**
 * One file list per commit. A commit's tree never changes, so entries live
 * until evicted; the revision and every file's ?v= come from it, and files are
 * cached by blob sha (content), so a publish only refetches files that changed.
 */
interface CommitTree {
  commit: string;
  revision: string;
  byPath: Map<string, string>;
}
const COMMIT_TREE_MAX_ENTRIES = 500;
const commitTreeCache = new Map<string, CommitTree>();
const commitTreeInflight = new Map<string, Promise<CommitTree | null>>();
const commitTreeFailedUntil = new Map<string, number>();
const COMMIT_TREE_BACKOFF_MS = 60_000;
/** appId -> slug, learned from access checks; the commit notify only carries appId. */
const appSlugByAppId = new Map<string, { slug: string; at: number }>();
/** Failed head lookups (e.g. GitHub installation rate limit) — don't retry per request. */
const headLookupFailedUntil = new Map<string, number>();
const HEAD_LOOKUP_BACKOFF_MS = 60_000;
/**
 * Last head answer per app, kept after the 60s freshness window so the next
 * lookup can be conditional (If-None-Match → 304, free against the rate limit)
 * and so a rate-limited host can keep serving the last known commit.
 */
const headLastKnown = new Map<string, { sha: string; etag?: string; at: number }>();
const HEAD_LAST_KNOWN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Installation-wide: once GitHub says the budget is 0, no app asks again until reset. */
let headRateLimitedUntil = 0;
const HEAD_RATE_LIMIT_MAX_PAUSE_MS = 60 * 60 * 1000;
const repoRefInflight = new Map<string, Promise<string | undefined>>();

/** Parsed app db config (Phase 3.3) — keyed by namespace + slug + revision, not per-user auth. */
export interface AppDbConfigCacheEntry {
  config: AppDataSourcesFile;
  linkedContent?: string;
  databasesContent?: string;
}

const appDbConfigCache = new Map<string, SwrEntry<AppDbConfigCacheEntry>>();


/** Sweep interval — purge expired entries every 5 minutes */
const SWEEP_INTERVAL_MS = 300_000;

function sweepExpired(): void {
  const now = Date.now();
  for (const [key, entry] of repoFileCache) {
    if (now > entry.staleUntil) repoFileCache.delete(key);
  }
  for (const [key, entry] of appDbConfigCache) {
    if (now > entry.staleUntil) appDbConfigCache.delete(key);
  }
  for (const cache of [accessCache, transpileCache, repoRevisionCache, repoCredentialsCache, repoRefCache]) {
    for (const [key, entry] of cache) {
      if (now > (entry as TimedEntry<unknown>).expiresAt) {
        cache.delete(key);
      }
    }
  }
}

/** Periodic sweep so stale entries don't linger if never re-read */
const _sweepTimer = setInterval(sweepExpired, SWEEP_INTERVAL_MS);
// Allow Node to exit even if the timer is still alive
if (typeof _sweepTimer === "object" && "unref" in _sweepTimer) {
  _sweepTimer.unref();
}

function runtimeAuthKey(auth: AppRuntimeRouteAuth): string {
  const session = auth.sessionToken ? `s:${auth.sessionToken.slice(0, 12)}` : "";
  const apiKey = auth.paprApiKey ? `k:${auth.paprApiKey.slice(0, 12)}` : "";
  const share = auth.shareToken ?? "";
  const visitor = auth.externalUserId ? `u:${auth.externalUserId}` : "";
  // Webhook runs never share an access entry with a visitor (and vice versa).
  const hook = auth.webhookGrant ? `w:${auth.webhookGrant.slice(-16)}` : "";
  return `${auth.namespaceId}:${auth.slug}:${share}:${session}:${apiKey}:${visitor}:${hook}`;
}

function readTimed<T>(cache: Map<string, TimedEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function writeTimed<T>(
  cache: Map<string, TimedEntry<T>>,
  key: string,
  value: T,
  ttlMs: number,
): void {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function contentFingerprint(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

/** Published repo files are identical for all authorized readers of an app revision. */
function appCacheScopeKey(auth: AppRuntimeRouteAuth): string {
  return `${auth.namespaceId}:${auth.slug}`;
}

function repoFileCacheKey(
  auth: AppRuntimeRouteAuth,
  revision: string,
  relativePath: string,
): string {
  return `${appCacheScopeKey(auth)}:${revision}:${relativePath}`;
}

/** Per-app git revision for cache keys (`.papr-cloud-revision` or repo head). */
export async function resolveAppCacheRevision(
  auth: AppRuntimeRouteAuth,
  bypassRevisionCache = false,
): Promise<string> {
  return getAppCacheRevision(auth, bypassRevisionCache);
}

async function resolveRevisionFromOrigin(auth: AppRuntimeRouteAuth): Promise<string> {
  try {
    const fetchFile = (path: string) => fetchRuntimeRepoFileOrigin(auth, path);
    const [markerFile, metaFile, headFile] = await Promise.all([
      fetchFile(PAPR_APP_CLOUD_REVISION_PATH),
      fetchFile(PAPR_APP_META_RELATIVE_PATH),
      fetchFile(CLOUD_REPO_HEAD_RELATIVE_PATH),
    ]);
    if (markerFile) {
      return parseAppCloudRevisionContent(markerFile.content);
    }
    if (metaFile) {
      const meta = parseCloudAppMetaRevision(metaFile.content);
      if (meta?.distRevision && meta.distRevision !== "0") {
        return meta.distRevision;
      }
    }
    return headFile ? parseCloudRepoHeadContent(headFile.content) : "0";
  } catch {
    return "0";
  }
}

async function getAppCacheRevision(
  auth: AppRuntimeRouteAuth,
  bypassRevisionCache: boolean,
): Promise<string> {
  const revKey = appCacheScopeKey(auth);
  const pinned = readTimed(pinnedCommitCache, revKey);
  if (pinned) {
    return pinned;
  }
  if (!bypassRevisionCache) {
    const cached = readTimed(repoRevisionCache, revKey);
    if (cached !== undefined) {
      return cached;
    }
  }

  const inflightKey = `${revKey}:${bypassRevisionCache ? "bypass" : "normal"}`;
  const inflight = revisionInflight.get(inflightKey);
  if (inflight) {
    return inflight;
  }

  const pending = resolveRevisionFromOrigin(auth)
    .then((revision) => {
      writeTimed(repoRevisionCache, revKey, revision, REPO_REVISION_TTL_MS);
      return revision;
    })
    .finally(() => {
      revisionInflight.delete(inflightKey);
    });
  revisionInflight.set(inflightKey, pending);
  return pending;
}

export function cacheRuntimeRepoCredentials(
  auth: Pick<
    AppRuntimeRouteAuth,
    "namespaceId" | "slug" | "paprApiKey" | "sessionToken" | "shareToken" | "externalUserId"
  >,
  credentials: AppRuntimeRepoCredentials,
): void {
  const key = runtimeAuthKey(auth as AppRuntimeRouteAuth);
  writeTimed(
    repoCredentialsCache,
    key,
    credentials,
    repoCredentialsCacheTtlMs(credentials.expiresAt),
  );
}

function readCachedRepoCredentials(
  auth: AppRuntimeRouteAuth,
): AppRuntimeRepoCredentials | undefined {
  return readTimed(repoCredentialsCache, runtimeAuthKey(auth));
}

async function fetchRuntimeRepoFileOrigin(
  auth: AppRuntimeRouteAuth,
  relativePath: string,
): Promise<{ content: string; contentType: string } | null> {
  if (isDirectGithubRepoFetchEnabled()) {
    const credentials = await getRepoCredentials(auth);
    if (credentials) {
      try {
        const ref = await resolveRepoRef(auth, credentials);
        return await fetchGithubRepoTextFile(credentials, relativePath, undefined, ref);
      } catch (err) {
        console.warn(
          `[CloudAppHost] Direct GitHub fetch failed for ${relativePath}, ` +
            `falling back to memory repo-file: ${(err as Error).message}`,
        );
      }
    }
  }
  return fetchRuntimeRepoFile(auth, relativePath);
}

async function getRepoCredentials(
  auth: AppRuntimeRouteAuth,
): Promise<AppRuntimeRepoCredentials | undefined> {
  let credentials = readCachedRepoCredentials(auth);
  if (!credentials) {
    try {
      credentials = await fetchRuntimeRepoCredentials(auth);
      cacheRuntimeRepoCredentials(auth, credentials);
    } catch (err) {
      console.warn(
        `[CloudAppHost] Runtime repo-credentials failed, falling back to memory repo-file: ` +
          `${(err as Error).message}`,
      );
    }
  }
  return credentials;
}

const FULL_SHA = /^[0-9a-f]{40}$/i;

function toCommitTree(commit: string, files: { path: string; sha: string }[]): CommitTree | null {
  // A listing with no index.html means the app prefix didn't match (or an odd
  // repo layout): never let it turn every request into a 404.
  if (!files.some((f) => f.path === "index.html")) return null;
  return {
    commit,
    revision: revisionFromTree(files),
    byPath: new Map(files.map((f) => [f.path, f.sha])),
  };
}

async function loadCommitTree(
  credentials: AppRuntimeRepoCredentials,
  commit: string,
): Promise<CommitTree | null> {
  const key = `${credentials.githubOrg}/${credentials.repoName}/${credentials.repoPath}@${commit}`;
  const hit = commitTreeCache.get(key);
  if (hit) return hit;
  if ((commitTreeFailedUntil.get(key) ?? 0) > Date.now()) return null;
  const inflight = commitTreeInflight.get(key);
  if (inflight) return inflight;
  const sharedKey = `tree|${key}`;
  const pending = (async (): Promise<CommitTree | null> => {
    let files: { path: string; sha: string }[] | null = null;
    if (isGcsSharedCacheEnabled()) {
      const shared = await gcsCacheGet(sharedKey);
      if (shared) {
        try {
          files = JSON.parse(shared.content) as { path: string; sha: string }[];
        } catch {
          files = null;
        }
      }
    }
    if (!files) {
      files = await fetchGithubCommitTree(credentials, commit);
      if (files && isGcsSharedCacheEnabled()) {
        gcsCachePut(
          sharedKey,
          { content: JSON.stringify(files), contentType: "application/json" },
          Date.now() + REPO_FILE_STALE_MS,
        );
      }
    }
    const tree = files ? toCommitTree(commit, files) : null;
    if (!tree) {
      commitTreeFailedUntil.set(key, Date.now() + COMMIT_TREE_BACKOFF_MS);
      return null;
    }
    if (commitTreeCache.size >= COMMIT_TREE_MAX_ENTRIES) {
      const oldest = commitTreeCache.keys().next().value;
      if (oldest !== undefined) commitTreeCache.delete(oldest);
    }
    commitTreeCache.set(key, tree);
    return tree;
  })()
    .catch((err: Error) => {
      commitTreeFailedUntil.set(key, Date.now() + COMMIT_TREE_BACKOFF_MS);
      console.warn(`[CloudAppHost] Commit tree lookup failed, reading by path: ${err.message.slice(0, 300)}`);
      return null;
    })
    .finally(() => commitTreeInflight.delete(key));
  commitTreeInflight.set(key, pending);
  return pending;
}

/**
 * The app's file list at the commit being served, or null (direct GitHub off,
 * commit unknown, lookup failed) — callers then use today's by-path reads.
 */
async function getAppCommitTree(
  auth: AppRuntimeRouteAuth,
): Promise<{ tree: CommitTree; credentials: AppRuntimeRepoCredentials } | null> {
  if (!isDirectGithubRepoFetchEnabled()) return null;
  const credentials = await getRepoCredentials(auth);
  if (!credentials) return null;
  const ref = await resolveRepoRef(auth, credentials);
  if (!ref || !FULL_SHA.test(ref)) return null;
  const tree = await loadCommitTree(credentials, ref.toLowerCase());
  return tree ? { tree, credentials } : null;
}

function normalizeAppPath(relativePath: string): string {
  return relativePath.replace(/\\/g, "/").replace(/^\.?\/+/, "");
}

/**
 * Content revision of the served commit: hash of every served file's blob sha
 * (jobs/, databases/, data/, __papr__/ excluded). Moves on a CSS-only publish,
 * stays put on a jobs-only one. Null when the file list is unavailable.
 */
export async function resolveAppContentRevision(auth: AppRuntimeRouteAuth): Promise<string | null> {
  try {
    return (await getAppCommitTree(auth))?.tree.revision ?? null;
  } catch {
    return null;
  }
}

/**
 * The commit being served, when the app has its own repo (Sync V3). This is the
 * team's current version: a collaborator copy compares it with the commit it
 * is based on. Null for legacy namespace repos (every app shares one history,
 * so another app's publish would move it) or when the head is unknown.
 */
export async function resolveAppServedCommit(auth: AppRuntimeRouteAuth): Promise<string | null> {
  try {
    if (!isDirectGithubRepoFetchEnabled()) return null;
    const credentials = await getRepoCredentials(auth);
    if (!credentials || !isAppRepoRootPath(credentials.repoPath)) return null;
    const ref = await resolveRepoRef(auth, credentials);
    return ref && FULL_SHA.test(ref) ? ref.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Per-file ?v= values for the served commit (changes only when that file changes). */
export async function resolveAppFileVersions(
  auth: AppRuntimeRouteAuth,
): Promise<((relativePath: string) => string | undefined) | null> {
  try {
    const found = await getAppCommitTree(auth);
    if (!found) return null;
    const { byPath } = found.tree;
    return (relativePath) => {
      const sha = byPath.get(normalizeAppPath(relativePath));
      return sha ? fileVersionFromBlobSha(sha) : undefined;
    };
  } catch {
    return null;
  }
}

/** Read one file by blob sha: identical content is fetched once, whatever the commit. */
async function fetchBlobFile(
  credentials: AppRuntimeRepoCredentials,
  commit: string,
  relativePath: string,
  blobSha: string,
): Promise<{ content: string; contentType: string } | null> {
  const ext = relativePath.slice(relativePath.lastIndexOf(".") + 1).toLowerCase();
  const key = `blob:${blobSha}:${ext}`;
  const entry = repoFileCache.get(key);
  if (entry?.value) return entry.value;
  if (isGcsSharedCacheEnabled()) {
    const shared = await gcsCacheGet(key);
    if (shared) {
      const file = { content: shared.content, contentType: shared.contentType };
      writeRepoFileEntry(key, file);
      return file;
    }
  }
  const file = await fetchGithubRepoTextFile(credentials, relativePath, undefined, commit);
  if (file) {
    writeRepoFileEntry(key, file);
    if (isGcsSharedCacheEnabled()) {
      gcsCachePut(key, file, Date.now() + REPO_FILE_STALE_MS);
    }
  }
  return file;
}

/** Slug for a published app, if this instance has served it (no memory call). */
export function lookupCachedSlugForApp(namespaceId: string, appId: string): string | null {
  return appSlugByAppId.get(`${namespaceId}:${appId}`)?.slug ?? null;
}

async function readSharedPin(key: string): Promise<{ sha: string; at: number } | null> {
  if (!isGcsSharedCacheEnabled()) return null;
  const cached = readTimed(sharedPinReadCache, key);
  if (cached !== undefined) return cached;
  let pin: { sha: string; at: number } | null = null;
  try {
    const shared = await gcsCacheGet(`pin|${key}`);
    if (shared) {
      const parsed = JSON.parse(shared.content) as { sha?: string; at?: number };
      if (parsed.sha && FULL_SHA.test(parsed.sha) && typeof parsed.at === "number") {
        pin = { sha: parsed.sha.toLowerCase(), at: parsed.at };
      }
    }
  } catch {
    pin = null;
  }
  writeTimed(sharedPinReadCache, key, pin, SHARED_PIN_READ_TTL_MS);
  return pin;
}

/** Head lookup failed: newest of this instance's last known commit and the shared publish pin. */
async function fallbackRef(
  key: string,
  lastKnown: { sha: string; at: number } | undefined,
): Promise<string | undefined> {
  const pin = await readSharedPin(key);
  if (pin && (!lastKnown || pin.at > lastKnown.at)) {
    headLastKnown.set(key, { sha: pin.sha, at: pin.at });
    return pin.sha;
  }
  return lastKnown?.sha;
}

async function resolveRepoRef(
  auth: AppRuntimeRouteAuth,
  credentials: AppRuntimeRepoCredentials,
): Promise<string | undefined> {
  const key = appCacheScopeKey(auth);
  const pinned = readTimed(pinnedCommitCache, key);
  if (pinned) {
    return pinned;
  }
  const cached = readTimed(repoRefCache, key);
  if (cached) {
    return cached;
  }
  const now = Date.now();
  const lastKnown = headLastKnown.get(key);
  const usableLastKnown =
    lastKnown && now - lastKnown.at < HEAD_LAST_KNOWN_MAX_AGE_MS ? lastKnown : undefined;
  if (headRateLimitedUntil > now) {
    // Budget is gone: last known commit beats a doomed call (and beats branch reads).
    return fallbackRef(key, usableLastKnown);
  }
  if ((headLookupFailedUntil.get(key) ?? 0) > now) {
    return fallbackRef(key, usableLastKnown);
  }
  const inflight = repoRefInflight.get(key);
  if (inflight) {
    return inflight;
  }
  const pending = fetchGithubBranchHead(credentials, { etag: usableLastKnown?.etag })
    .then((result) => {
      const sha = result.notModified ? usableLastKnown!.sha : result.sha;
      const etag = result.notModified ? usableLastKnown!.etag : result.etag;
      headLastKnown.set(key, { sha, etag, at: Date.now() });
      writeTimed(repoRefCache, key, sha, REPO_REVISION_TTL_MS);
      return sha;
    })
    .catch((err: Error) => {
      if (err instanceof GithubRateLimitError) {
        const until = Math.min(err.resetAt, Date.now() + HEAD_RATE_LIMIT_MAX_PAUSE_MS);
        if (until > headRateLimitedUntil) {
          headRateLimitedUntil = until;
          console.warn(
            `[CloudAppHost] GitHub rate limit hit — pausing head lookups for ` +
              `${Math.round((until - Date.now()) / 1000)}s`,
          );
        }
        return fallbackRef(key, usableLastKnown);
      }
      // Fall back to the last known commit, else branch-name reads (old behaviour).
      headLookupFailedUntil.set(key, Date.now() + HEAD_LOOKUP_BACKOFF_MS);
      console.warn(`[CloudAppHost] Head SHA lookup failed, reading by branch: ${err.message.slice(0, 420)}`);
      return fallbackRef(key, usableLastKnown);
    })
    .finally(() => repoRefInflight.delete(key));
  repoRefInflight.set(key, pending);
  return pending;
}

/** Pin an app to a just-published commit so the next request serves it (call after invalidating). */
export function pinPublishedAppCommit(namespaceId: string, slug: string, commitSha: string): void {
  const sha = commitSha.trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    return;
  }
  writeTimed(repoRefCache, `${namespaceId}:${slug}`, sha, REPO_REVISION_TTL_MS);
  // Also key the file caches by this SHA. Otherwise the revision is re-resolved
  // from origin and, if that fails, falls back to "0" — a key that can still hold
  // the previous commit's files in the shared GCS cache (QA: ~12s of old code
  // served after the switch).
  writeTimed(repoRevisionCache, `${namespaceId}:${slug}`, sha, REPO_REVISION_TTL_MS);
  writeTimed(pinnedCommitCache, `${namespaceId}:${slug}`, sha, PINNED_COMMIT_TTL_MS);
  // A published commit is newer than any earlier head answer: make it the
  // fallback too, so an expired pin during a GitHub pause never rolls back.
  // No ETag: the next lookup is a full one.
  const at = Date.now();
  headLastKnown.set(`${namespaceId}:${slug}`, { sha, at });
  sharedPinReadCache.delete(`${namespaceId}:${slug}`);
  if (isGcsSharedCacheEnabled()) {
    // Outside the namespace:slug: prefix, so the invalidation that runs just
    // before this (an async prefix delete) can't remove it.
    gcsCachePut(
      `pin|${namespaceId}:${slug}`,
      { content: JSON.stringify({ sha: sha.toLowerCase(), at }), contentType: "application/json" },
      at + SHARED_PIN_TTL_MS,
    );
  }
}

function writeRepoFileEntry(
  key: string,
  value: { content: string; contentType: string } | null,
): void {
  // Never long-cache missing files — a transient GitHub/memory 404 must not
  // make published apps look dead for hours until desktop sync busts cache.
  if (!value) {
    repoFileCache.delete(key);
    return;
  }
  const now = Date.now();
  repoFileCache.set(key, {
    value,
    freshUntil: now + REPO_FILE_FRESH_MS,
    staleUntil: now + REPO_FILE_STALE_MS,
  });
}

export async function fetchCachedRuntimeRepoFile(
  auth: AppRuntimeRouteAuth,
  relativePath: string,
  opts?: {
    /**
     * Skip fresh/stale windows and refetch from origin (falling back to the
     * cached value on failure). Set when the browser reloads (F5 / hard reload)
     * so publishers see synced changes immediately.
     * Bypasses the GCS L2 cache too (it holds the same possibly-stale copy).
     */
    bypassFresh?: boolean;
    /**
     * Return null only when origin says the file doesn't exist; rethrow fetch
     * failures. Callers that turn a miss into a 4xx need this so an outage
     * isn't reported as the publisher's mistake.
     */
    strict?: boolean;
  },
): Promise<{ content: string; contentType: string } | null> {
  // Preferred path: the commit's file list says which blob this path is, and
  // blobs are cached by content — exact for every commit, never stale.
  try {
    const found = await getAppCommitTree(auth);
    if (found) {
      const blobSha = found.tree.byPath.get(normalizeAppPath(relativePath));
      if (!blobSha) return null; // not in this commit
      const file = await fetchBlobFile(found.credentials, found.tree.commit, relativePath, blobSha);
      if (file) return file;
    }
  } catch (err) {
    // Fall through to the by-path read; with strict it rethrows if origin is really down.
    console.warn(`[CloudAppHost] Blob read failed for ${relativePath}, reading by path: ${(err as Error).message.slice(0, 200)}`);
  }

  const revision = await getAppCacheRevision(auth, opts?.bypassFresh === true);
  const key = repoFileCacheKey(auth, revision, relativePath);
  const now = Date.now();
  const entry = repoFileCache.get(key);

  if (opts?.bypassFresh) {
    try {
      const file = await fetchRuntimeRepoFileOrigin(auth, relativePath);
      writeRepoFileEntry(key, file);
      if (file && isGcsSharedCacheEnabled()) {
        gcsCachePut(key, file, Date.now() + REPO_FILE_FRESH_MS);
      }
      return file;
    } catch (err) {
      // Origin refetch failed — fall back to cached hit only (never a cached miss).
      if (entry?.value && now <= entry.staleUntil) {
        return entry.value;
      }
      if (opts?.strict) throw err;
      return null;
    }
  }

  if (entry?.value && now <= entry.freshUntil) {
    return entry.value;
  }

  if (entry?.value && now <= entry.staleUntil) {
    // Stale-while-revalidate: serve stale immediately, refresh in background.
    if (!entry.revalidating) {
      entry.revalidating = true;
      void fetchRuntimeRepoFileOrigin(auth, relativePath)
        .then((file) => writeRepoFileEntry(key, file))
        .catch(() => {
          // Keep serving stale on refresh failure; next request retries.
          entry.revalidating = false;
        });
    }
    return entry.value;
  }

  // DB config must match memory allowlist — never serve stale deploy snapshots.
  const skipDeploySnapshot =
    relativePath === "data-sources.json" ||
    relativePath === "linked-databases.json" ||
    relativePath === "data/databases.json";

  // L2b: immutable deploy snapshot (Sync now warm) — revision-pinned, no origin hop.
  if (!skipDeploySnapshot && isGcsSharedCacheEnabled()) {
    const snapshot = await gcsDeploySnapshotGet(
      auth.namespaceId,
      auth.slug,
      revision,
      relativePath,
    );
    if (snapshot) {
      const file = {
        content: snapshot.content,
        contentType: snapshot.contentType,
      };
      writeRepoFileEntry(key, file);
      return file;
    }
  }

  // L2: shared GCS cache — lets a fresh Cloud Run instance reuse content
  // another instance already fetched, skipping the memory-server chain.
  if (isGcsSharedCacheEnabled()) {
    const shared = await gcsCacheGet(key);
    if (shared) {
      const staleUntil =
        shared.freshUntil + (REPO_FILE_STALE_MS - REPO_FILE_FRESH_MS);
      if (now <= shared.freshUntil || now <= staleUntil) {
        writeRepoFileEntry(key, {
          content: shared.content,
          contentType: shared.contentType,
        });
        return { content: shared.content, contentType: shared.contentType };
      }
    }
  }

  const file = await fetchRuntimeRepoFileOrigin(auth, relativePath);
  writeRepoFileEntry(key, file);
  if (file && isGcsSharedCacheEnabled()) {
    gcsCachePut(key, file, Date.now() + REPO_FILE_FRESH_MS);
  }
  return file;
}

function appDbConfigCacheKey(
  namespaceId: string,
  slug: string,
  revision: string,
): string {
  return `${namespaceId}:${slug}:${revision}:app-db-config`;
}

export function readAppDbConfigCache(
  namespaceId: string,
  slug: string,
  revision: string,
): AppDbConfigCacheEntry | undefined {
  const key = appDbConfigCacheKey(namespaceId, slug, revision);
  const entry = appDbConfigCache.get(key);
  if (!entry) {
    return undefined;
  }
  if (Date.now() > entry.staleUntil) {
    appDbConfigCache.delete(key);
    return undefined;
  }
  return entry.value;
}

export function writeAppDbConfigCache(
  namespaceId: string,
  slug: string,
  revision: string,
  value: AppDbConfigCacheEntry,
): void {
  const key = appDbConfigCacheKey(namespaceId, slug, revision);
  const now = Date.now();
  appDbConfigCache.set(key, {
    value,
    freshUntil: now + REPO_FILE_FRESH_MS,
    staleUntil: now + REPO_FILE_STALE_MS,
  });
}

function invalidateAppDbConfigCacheByPrefix(prefix: string): void {
  for (const key of appDbConfigCache.keys()) {
    if (key.startsWith(prefix)) {
      appDbConfigCache.delete(key);
    }
  }
}

/** Drop cached data-sources + linked-databases bundle for one published app. */
export function invalidateAppDbConfigCacheForApp(
  namespaceId: string,
  slug: string,
): void {
  invalidateAppDbConfigCacheByPrefix(`${namespaceId}:${slug}:`);
}

export async function validateCachedAccess(
  publishResolver: AppPublishResolver,
  runtimeAuth: AppRuntimeRouteAuth,
  stats?: { cacheHit?: boolean },
  callerEmail?: string,
): Promise<AppAccessContext | null> {
  const key = runtimeAuthKey(runtimeAuth);
  const cached = readTimed(accessCache, key);
  if (cached !== undefined) {
    if (stats) {
      stats.cacheHit = true;
    }
    return cached;
  }

  if (stats) {
    stats.cacheHit = false;
  }

  const access = await publishResolver.validateAccess({
    namespaceId: runtimeAuth.namespaceId,
    slug: runtimeAuth.slug,
    paprApiKey: runtimeAuth.paprApiKey,
    sessionToken: runtimeAuth.sessionToken,
    shareToken: runtimeAuth.shareToken,
    externalUserId: runtimeAuth.externalUserId,
    callerEmail,
  });
  // Do not negative-cache denials — shared cookies can briefly point at the wrong app.
  if (access !== null) {
    writeTimed(accessCache, key, access, ACCESS_TTL_MS);
    if (access.appId) {
      appSlugByAppId.set(`${runtimeAuth.namespaceId}:${access.appId}`, {
        slug: runtimeAuth.slug,
        at: Date.now(),
      });
    }
  }
  return access;
}

export async function getCachedTranspiledTypeScript(
  auth: AppRuntimeRouteAuth,
  relativePath: string,
  content: string,
): Promise<MiniAppTranspileResult> {
  if (!isMiniAppTypeScriptFile(relativePath)) {
    return { success: true, code: content };
  }

  const key = `${runtimeAuthKey(auth)}:${relativePath}:${contentFingerprint(content)}`;
  const cached = readTimed(transpileCache, key);
  if (cached !== undefined) {
    return cached;
  }

  const result = await transpileMiniAppTypeScript(content, relativePath);
  writeTimed(transpileCache, key, result, TRANSPILE_TTL_MS);
  return result;
}

/** Browser + CDN cache policy for published app static assets. */
export function cacheControlForAppAsset(
  requestedPath: string,
  options: { transpiled?: boolean; versioned?: boolean } = {},
): { cacheControl: string; cdnCacheControl?: string } | null {
  if (requestedPath === "index.html") {
    return { cacheControl: "no-cache, must-revalidate" };
  }
  // ?v={revision} from index.html: a new publish is a new URL, so this exact
  // URL never changes and can be cached for good.
  if (requestedPath.startsWith("dist/") || options.versioned) {
    return {
      cacheControl: "public, max-age=31536000, immutable",
      cdnCacheControl: "public, max-age=31536000, immutable",
    };
  }
  const ext = requestedPath.slice(requestedPath.lastIndexOf(".")).toLowerCase();
  const staticExts = [
    ".css", ".js", ".mjs", ".ts", ".tsx", ".svg",
    ".woff", ".woff2", ".png", ".jpg", ".jpeg", ".webp", ".ico", ".json",
  ];
  if (staticExts.includes(ext)) {
    // Unversioned (linked from JS/CSS, or an older index.html): revalidate on
    // every load. The host's repo-file cache keeps this cheap, and a publish
    // shows up on the next reload instead of up to an hour later.
    return {
      cacheControl: "public, no-cache",
      cdnCacheControl: "public, max-age=60",
    };
  }
  return null;
}

/** @deprecated Use cacheControlForAppAsset return value — kept for callers expecting string. */
export function cacheControlHeaderForAppAsset(
  requestedPath: string,
  options: { transpiled?: boolean } = {},
): string | null {
  return cacheControlForAppAsset(requestedPath, options)?.cacheControl ?? null;
}

/** Reset caches (unit tests). */
export function resetCloudAppHostCachesForTests(): void {
  repoFileCache.clear();
  repoRevisionCache.clear();
  revisionInflight.clear();
  accessCache.clear();
  repoCredentialsCache.clear();
  transpileCache.clear();
  appDbConfigCache.clear();
  repoRefCache.clear();
  repoRefInflight.clear();
  pinnedCommitCache.clear();
  headLookupFailedUntil.clear();
  headLastKnown.clear();
  headRateLimitedUntil = 0;
  sharedPinReadCache.clear();
  commitTreeCache.clear();
  commitTreeInflight.clear();
  commitTreeFailedUntil.clear();
  appSlugByAppId.clear();
}

function invalidateAccessCacheByPrefix(prefix: string): void {
  for (const key of accessCache.keys()) {
    if (key.startsWith(prefix)) {
      accessCache.delete(key);
    }
  }
}

/** Drop cached access after publish / permission changes (same key prefix as runtimeAuthKey). */
export function invalidateAccessCacheForPublishedApp(
  namespaceId: string,
  slug: string,
): void {
  invalidateAccessCacheByPrefix(`${namespaceId}:${slug}:`);
}

/** Broader access invalidation when publish slug is unknown. */
export function invalidateAccessCacheForNamespace(namespaceId: string): void {
  invalidateAccessCacheByPrefix(`${namespaceId}:`);
}

/** Drop cached repo files after desktop sync so the next fetch sees the new head. */
export function invalidateRepoCacheForPublishedApp(
  namespaceId: string,
  slug: string,
): void {
  const prefix = `${namespaceId}:${slug}:`;
  for (const key of repoFileCache.keys()) {
    if (key.startsWith(prefix)) {
      repoFileCache.delete(key);
    }
  }
  for (const key of repoRevisionCache.keys()) {
    if (key.startsWith(prefix)) {
      repoRevisionCache.delete(key);
    }
  }
  for (const key of transpileCache.keys()) {
    if (key.startsWith(prefix)) {
      transpileCache.delete(key);
    }
  }
  pinnedCommitCache.delete(prefix.slice(0, -1));
  headLookupFailedUntil.delete(prefix.slice(0, -1));
  for (const key of repoRefCache.keys()) {
    if (key === prefix.slice(0, -1) || key.startsWith(prefix)) {
      repoRefCache.delete(key);
    }
  }
  invalidateAppDbConfigCacheByPrefix(prefix);
  invalidateAccessCacheForPublishedApp(namespaceId, slug);
  invalidateBackendArtifactCacheForPublishedApp(namespaceId, slug);
  invalidateDbTokenCacheForPublishedApp(namespaceId, slug);
  for (const key of repoCredentialsCache.keys()) {
    if (key.startsWith(prefix)) {
      repoCredentialsCache.delete(key);
    }
  }
  gcsCacheDeleteByApp(namespaceId, slug);
  gcsDeploySnapshotDeleteByApp(namespaceId, slug);
}

/** Broader invalidation when publish slug is unknown (Pub/Sub commit fanout). */
export function invalidateRepoCacheForNamespace(namespaceId: string): void {
  const prefix = `${namespaceId}:`;
  for (const key of repoFileCache.keys()) {
    if (key.startsWith(prefix)) {
      repoFileCache.delete(key);
    }
  }
  for (const key of repoRevisionCache.keys()) {
    if (key.startsWith(prefix)) {
      repoRevisionCache.delete(key);
    }
  }
  invalidateAppDbConfigCacheByPrefix(prefix);
  invalidateAccessCacheForNamespace(namespaceId);
  invalidateBackendArtifactCacheForNamespace(namespaceId);
  invalidateDbTokenCacheForNamespace(namespaceId);
  gcsCacheDeleteByNamespace(namespaceId);
}
