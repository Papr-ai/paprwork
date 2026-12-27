/**
 * Cloud App Host → Memory server runtime APIs (multi-tenant credentials).
 *
 * Uses PAPR_CLOUD_APP_HOST_KEY for service auth. Memory validates publish ACL
 * and returns Turso/repo credentials for the app owner — not the host key identity.
 */

import { runtimeAuditHeaders } from "../mcp/connectorAudit.js";
import type {
  AppRuntimeRouteAuth,
  AppRuntimeRepoCredentials,
  ClientTokenScope,
} from "./types.js";
import type {
  WorkspaceLogAppendBatchRequest,
  WorkspaceLogAppendBatchResponse,
  WorkspaceLogAppendRequest,
  WorkspaceLogAppendResponse,
  WorkspaceLogHostScope,
} from "../../../core/types/workspaceLog.js";
import { getMemoryServerBaseUrl, cloudApiFetch } from "../../utils/cloudApiClient.js";
import { buildCloudVaultRequestBody } from "../../../core/utils/cloudReposScope.js";
import {
  mergeRuntimeVaultKeyNames,
  runtimeVaultKeyLookupScopes,
} from "./runtimeVaultKeyScopes.js";

export function getCloudAppHostKey(): string {
  const key = getServiceSecret("PAPR_CLOUD_APP_HOST_KEY");
  if (!key) {
    throw new Error(
      "PAPR_CLOUD_APP_HOST_KEY is required for Cloud App Host runtime calls",
    );
  }
  return key;
}

const DEFAULT_RUNTIME_FETCH_TIMEOUT_MS = Number(
  process.env.CLOUD_APP_HOST_MEMORY_TIMEOUT_MS ?? 90_000,
);

/** Abort hung memory.papr.ai calls before Cloud Run's 120s request limit. */
export async function runtimeFetch(
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_RUNTIME_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(
        `Memory server request timed out after ${timeoutMs}ms`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function runtimeHeaders(auth: AppRuntimeRouteAuth): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Cloud-App-Host-Key": getCloudAppHostKey(),
    ...runtimeAuditHeaders(),
  };
  if (auth.paprApiKey) {
    headers["X-API-Key"] = auth.paprApiKey;
  }
  if (auth.sessionToken) {
    headers["X-Session-Token"] = auth.sessionToken;
  }
  return headers;
}

/** Common auth fields for memory runtime POST bodies (session + key + share link). */
export function runtimeAuthPayload(
  auth: AppRuntimeRouteAuth,
): Record<string, string> {
  const payload: Record<string, string> = {
    namespaceId: auth.namespaceId,
    slug: auth.slug,
  };
  if (auth.paprApiKey) payload.paprApiKey = auth.paprApiKey;
  if (auth.shareToken) payload.shareToken = auth.shareToken;
  if (auth.sessionToken) payload.sessionToken = auth.sessionToken;
  if (auth.externalUserId) {
    payload.external_user_id = auth.externalUserId;
    payload.user_id = auth.externalUserId;
  }
  if (auth.webhookGrant) payload.webhookGrant = auth.webhookGrant;
  return payload;
}

import {
  dbTokenCacheExpiresAt,
  dbTokenCacheKey,
  readDbTokenCache,
  writeDbTokenCache,
} from "./dbTokenRuntimeCache.js";

type DbTokenBundle = { tursoUrl: string; authToken: string; expiresAt?: string };

/**
 * In-flight db-token requests, keyed exactly like the cache. Concurrent callers
 * for the same app + caller + database + scope share one memory call. The entry
 * is removed as soon as it settles, so a failure is only seen by requests that
 * were already waiting on it — nothing is remembered afterwards.
 */
const dbTokenInflight = new Map<string, Promise<DbTokenBundle>>();

/** Per-minute tally of db-token traffic, logged so the next burst names its source. */
const dbTokenTally = new Map<string, { fetched: number; shared: number; failed: number; lastStatus?: number }>();
let dbTokenTallyTimer: ReturnType<typeof setTimeout> | null = null;
const DB_TOKEN_TALLY_MS = 60_000;

function tallyDbToken(
  auth: AppRuntimeRouteAuth,
  database: string,
  clientScope: ClientTokenScope | undefined,
  kind: "fetched" | "shared" | "failed",
  status?: number,
): void {
  // App + database + scope only: never session tokens or keys.
  const label = `${auth.namespaceId}/${auth.slug} db=${database}${clientScope ? ` scope=${clientScope.mode}:${clientScope.tables.length}t` : ""}`;
  const row = dbTokenTally.get(label) ?? { fetched: 0, shared: 0, failed: 0 };
  row[kind]++;
  if (status !== undefined) row.lastStatus = status;
  dbTokenTally.set(label, row);
  if (!dbTokenTallyTimer) {
    dbTokenTallyTimer = setTimeout(flushDbTokenTally, DB_TOKEN_TALLY_MS);
    dbTokenTallyTimer.unref?.();
  }
}

/** Exported for tests. */
export function flushDbTokenTally(): string | undefined {
  if (dbTokenTallyTimer) clearTimeout(dbTokenTallyTimer);
  dbTokenTallyTimer = null;
  if (dbTokenTally.size === 0) return undefined;
  const rows = [...dbTokenTally.entries()].sort((a, b) => b[1].fetched - a[1].fetched);
  dbTokenTally.clear();
  const total = rows.reduce((n, [, r]) => n + r.fetched, 0);
  const line =
    `[DbToken] last 60s: ${total} memory call(s) across ${rows.length} app/db; ` +
    rows
      .slice(0, 8)
      .map(([k, r]) => `${k} fetched=${r.fetched} shared=${r.shared} failed=${r.failed}${r.lastStatus ? ` last=${r.lastStatus}` : ""}`)
      .join("; ");
  console.log(line);
  return line;
}

/** Reset in-flight map and tally (unit tests). */
export function resetDbTokenInflightForTests(): void {
  dbTokenInflight.clear();
  dbTokenTally.clear();
  if (dbTokenTallyTimer) clearTimeout(dbTokenTallyTimer);
  dbTokenTallyTimer = null;
}

export async function fetchRuntimeDbToken(
  auth: AppRuntimeRouteAuth,
  database: string,
  clientScope?: ClientTokenScope,
): Promise<DbTokenBundle> {
  const cacheKey =
    dbTokenCacheKey(auth, database) +
    (clientScope ? `|client:${clientScope.mode}:${clientScope.tables.join(",")}` : "");
  const cached = readDbTokenCache(cacheKey, Date.now());
  if (cached) {
    return cached;
  }
  const pending = dbTokenInflight.get(cacheKey);
  if (pending) {
    tallyDbToken(auth, database, clientScope, "shared");
    return pending;
  }
  const request = requestRuntimeDbToken(auth, database, clientScope, cacheKey).finally(() => {
    dbTokenInflight.delete(cacheKey);
  });
  dbTokenInflight.set(cacheKey, request);
  return request;
}

async function requestRuntimeDbToken(
  auth: AppRuntimeRouteAuth,
  database: string,
  clientScope: ClientTokenScope | undefined,
  cacheKey: string,
): Promise<DbTokenBundle> {
  const now = Date.now();
  tallyDbToken(auth, database, clientScope, "fetched");
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/db-token`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        database,
        ...(clientScope
          ? { clientTables: clientScope.tables, clientMode: clientScope.mode }
          : {}),
      }),
    },
  );
  if (!res.ok) {
    tallyDbToken(auth, database, clientScope, "failed", res.status);
    console.warn(
      `[DbToken] ${res.status} for ${auth.namespaceId}/${auth.slug} db=${database}` +
        (clientScope ? ` scope=${clientScope.mode}:${clientScope.tables.length}t` : ""),
    );
    throw new Error(
      `Runtime db-token failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  const json = (await res.json()) as DbTokenBundle;
  writeDbTokenCache(cacheKey, {
    tursoUrl: json.tursoUrl,
    authToken: json.authToken,
    expiresAt: dbTokenCacheExpiresAt(json.expiresAt, now),
  });
  return { tursoUrl: json.tursoUrl, authToken: json.authToken, expiresAt: json.expiresAt };
}

/**
 * Signed read URL for an app file, authorized by the APP's sharing rules.
 * Same shape as fetchRuntimeDbToken: the host proves itself with its shared
 * secret and memory mints the link, so a Community or logged-out visitor
 * needs no key in the owner's namespace and nothing is ever made public.
 */
export async function fetchRuntimeFileUrl(
  auth: AppRuntimeRouteAuth,
  objectKey: string,
): Promise<{ url: string; expiresInSeconds: number }> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/file-url`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({ ...runtimeAuthPayload(auth), objectKey }),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Runtime file-url failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  return (await res.json()) as { url: string; expiresInSeconds: number };
}

/** Error carrying the memory status, so callers can fall back on 404 (older server). */
export class RuntimeFilesError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function runtimeFilesPost<T>(
  auth: AppRuntimeRouteAuth,
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await runtimeFetch(`${getMemoryServerBaseUrl()}${path}`, {
    method: "POST",
    headers: runtimeHeaders(auth),
    body: JSON.stringify({ ...runtimeAuthPayload(auth), ...body }),
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    let detail = text;
    try {
      detail = (JSON.parse(text) as { detail?: string }).detail ?? text;
    } catch {
      // not JSON
    }
    throw new RuntimeFilesError(detail, res.status);
  }
  return (await res.json()) as T;
}

/**
 * Upload URL for a published-app visitor. Memory checks the APP's sharing
 * rules (canWrite) and its per-app size cap, and derives the key from the
 * app's own namespace — so a signed-out visitor of a writable public app
 * (e.g. a job application form) can upload without a key in that workspace.
 */
export function fetchRuntimeFileUpload(
  auth: AppRuntimeRouteAuth,
  args: { sha256: string; sizeBytes: number; mime?: string | null; scope?: "app" | "user" },
): Promise<{ objectKey: string; uploadUrl: string | null; alreadyExists: boolean; scope: string; maxBytes: number }> {
  return runtimeFilesPost(auth, "/v1/cloud/apps/runtime/file-upload", {
    sha256: args.sha256,
    sizeBytes: args.sizeBytes,
    mime: args.mime ?? null,
    scope: args.scope ?? "app",
  });
}

/** Verify a published-app upload under the same app-access rules. */
export function fetchRuntimeFileCommit(
  auth: AppRuntimeRouteAuth,
  objectKey: string,
  sizeBytes: number,
): Promise<{ objectKey: string; verified: boolean; sizeBytes?: number; md5?: string; reason?: string }> {
  return runtimeFilesPost(auth, "/v1/cloud/apps/runtime/file-commit", { objectKey, sizeBytes });
}

export async function fetchRuntimeRepoCredentials(
  auth: AppRuntimeRouteAuth,
): Promise<AppRuntimeRepoCredentials> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/repo-credentials`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify(runtimeAuthPayload(auth)),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Runtime repo-credentials failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  return (await res.json()) as AppRuntimeRepoCredentials;
}

export async function fetchRuntimeRepoFile(
  auth: AppRuntimeRouteAuth,
  relativePath: string,
): Promise<{ content: string; contentType: string } | null> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/repo-file`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        relativePath,
      }),
    },
  );
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(
      `Runtime repo-file failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  const json = (await res.json()) as { content: string; contentType: string };
  return json;
}

export async function fetchRuntimeVaultKeyNames(
  auth: AppRuntimeRouteAuth,
): Promise<string[]> {
  if (!auth.sessionToken) {
    return [];
  }
  try {
    const lookups = runtimeVaultKeyLookupScopes(auth.namespaceId);
    const lists = await Promise.all(
      lookups.map(async ({ scope, query }) => {
        const res = await runtimeFetch(
          `${getMemoryServerBaseUrl()}/v1/cloud/vault/keys?${query}`,
          {
            method: "GET",
            headers: runtimeHeaders(auth),
          },
        );
        if (!res.ok) {
          console.warn(
            `[RuntimeVault] vault/keys ${scope} failed (${res.status}) for ${auth.namespaceId}/${auth.slug}`,
          );
          return [] as string[];
        }
        const json = (await res.json()) as { keys?: Array<{ name: string }> };
        return (json.keys ?? []).map((entry) => entry.name);
      }),
    );
    return mergeRuntimeVaultKeyNames(...lists);
  } catch (err) {
    console.warn(
      `[RuntimeVault] vault/keys list failed for ${auth.namespaceId}/${auth.slug}:`,
      (err as Error).message,
    );
    return [];
  }
}

/** Same resolution path as cloud bash/jobs — accurate per-app namespace context. */
/**
 * Open memory's vault change stream for the signed-in visitor (key names only).
 * Resolves to the raw SSE response; the caller reads it until `signal` aborts.
 */
export async function openRuntimeVaultEvents(
  auth: AppRuntimeRouteAuth,
  signal: AbortSignal,
): Promise<Response | null> {
  if (!auth.sessionToken) return null;
  const query = new URLSearchParams({ max_seconds: "240" });
  if (auth.namespaceId) query.set("namespace_id", auth.namespaceId);
  try {
    const res = await fetch(`${getMemoryServerBaseUrl()}/v1/cloud/vault/events?${query}`, {
      method: "GET",
      headers: { ...runtimeHeaders(auth), Accept: "text/event-stream" },
      signal,
    });
    return res.ok && res.body ? res : null;
  } catch {
    return null;
  }
}

export async function resolveMissingRuntimeVaultKeyNames(
  auth: AppRuntimeRouteAuth,
  keyNames: readonly string[],
): Promise<string[]> {
  const required = keyNames.map((name) => name.trim()).filter((name) => name.length > 0);
  if (required.length === 0) {
    return [];
  }
  if (!auth.sessionToken) {
    return required;
  }
  try {
    const { missing } = await resolveRuntimeVaultEnv(auth, { keyNames: required });
    return missing;
  } catch (err) {
    console.warn(
      `[RuntimeVault] vault-resolve failed for ${auth.namespaceId}/${auth.slug}, falling back to key list:`,
      (err as Error).message,
    );
    const present = new Set(await fetchRuntimeVaultKeyNames(auth));
    return required.filter((name) => !present.has(name));
  }
}

export async function syncRuntimeVaultKeys(
  auth: AppRuntimeRouteAuth,
  keys: Array<{
    name: string;
    value: string;
    shareScope?: "user" | "namespace" | "org";
    clientAccess?: "server" | "client";
    permission?: string;
  }>,
): Promise<{ synced: number }> {
  if (!auth.sessionToken) {
    throw new Error("Sign in required to save credentials");
  }
  const vaultKeys = keys.map((key) => ({
    name: key.name,
    value: key.value,
    shareScope: key.shareScope ?? "user",
    clientAccess: key.clientAccess ?? "server",
    permission: key.permission ?? "always_allow",
    source: "manual",
  }));
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/vault/sync`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify(buildCloudVaultRequestBody(vaultKeys, "user")),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Vault sync failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  return (await res.json()) as { synced: number };
}

export interface RuntimeVaultResolveResult {
  env: Record<string, string>;
  missing: string[];
}

/** Server-side only: resolve owner vs visitor vault keys for cloud bash/jobs. */
export async function resolveRuntimeVaultEnv(
  auth: AppRuntimeRouteAuth,
  options?: { keyNames?: string[] },
): Promise<RuntimeVaultResolveResult> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/vault-resolve`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        keyNames: options?.keyNames,
      }),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Runtime vault-resolve failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  const json = (await res.json()) as RuntimeVaultResolveResult;
  return { env: json.env ?? {}, missing: json.missing ?? [] };
}

export interface RuntimeVaultClientResolveResult {
  keys: Record<string, string>;
  missing: string[];
  rejected: string[];
}

/** Browser-safe: resolve publishable vault keys for mini-app frontend. */
export async function resolveRuntimeVaultClientKeys(
  auth: AppRuntimeRouteAuth,
  options?: { keyNames?: string[] },
): Promise<RuntimeVaultClientResolveResult> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/vault-client-resolve`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        keyNames: options?.keyNames,
      }),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Runtime vault-client-resolve failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  const json = (await res.json()) as RuntimeVaultClientResolveResult;
  return {
    keys: json.keys ?? {},
    missing: json.missing ?? [],
    rejected: json.rejected ?? [],
  };
}

export interface RuntimeBashRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RuntimeJobRunResult {
  jobId: string;
  name?: string;
  type?: string;
  status: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  lastOutput?: string;
  error?: string | null;
  backend?: string;
  tier?: string;
}

export interface RuntimeJobSummary {
  id: string;
  name?: string;
  type?: string;
  status?: string;
  lastRunAt?: string;
  completedAt?: string;
  lastOutput?: string;
  description?: string;
  /** Param names the job reads; pass them to a run as params. */
  inputs?: string[];
  /** "local-only" → the cloud refuses to run it; show "Open in Papr Work". */
  executionCapability?: string | null;
  localOnlyReason?: string | null;
  /** Opaque owner workspace id; pushed status events carry the same value. */
  ownerKey?: string;
}

/** Memory refused a cloud run because the job only runs in Papr Work desktop (409). */
export interface DesktopRequiredBody {
  error: "desktop_required";
  message: string;
  jobId?: string;
  jobName?: string;
  reason?: string | null;
  downloadUrl: string;
}

export class RuntimeDesktopRequiredError extends Error {
  constructor(readonly body: DesktopRequiredBody) {
    super(body.message);
    this.name = "RuntimeDesktopRequiredError";
  }
}

export function parseDesktopRequired(text: string): DesktopRequiredBody | null {
  try {
    const parsed = JSON.parse(text) as { detail?: unknown };
    const detail = (parsed.detail ?? parsed) as Partial<DesktopRequiredBody>;
    if (detail?.error !== "desktop_required") return null;
    return {
      error: "desktop_required",
      message: String(detail.message ?? "This job only runs in Papr Work desktop."),
      jobId: detail.jobId,
      jobName: detail.jobName,
      reason: detail.reason ?? null,
      downloadUrl: String(detail.downloadUrl ?? "https://papr.ai/download"),
    };
  } catch {
    return null;
  }
}

/**
 * One-time papr:// link that opens Papr Work signed in at this app (same primitive
 * as Claude's "Continue on your Mac"). Needs a signed-in session.
 */
export async function createDesktopHandoff(
  auth: AppRuntimeRouteAuth,
  view?: string,
): Promise<{ url: string; expiresAt: string } | null> {
  if (!auth.sessionToken) return null;
  const res = await runtimeFetch(`${getMemoryServerBaseUrl()}/v1/cloud/handoff/codes`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Session-Token": auth.sessionToken },
    body: JSON.stringify({
      appNamespaceId: auth.namespaceId,
      appSlug: auth.slug,
      ...(view ? { view } : {}),
      source: "web",
    }),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { url?: string; expiresAt?: string };
  if (!body.url?.startsWith("papr://")) return null;
  return { url: body.url, expiresAt: String(body.expiresAt ?? "") };
}

/** Run a synced job in cloud sandbox (GKE or process fallback on memory server). */
export async function runRuntimeJob(
  auth: AppRuntimeRouteAuth,
  input: {
    jobId: string;
    params?: Record<string, string>;
    timeoutMs?: number;
    tier?: "sandbox" | "ephemeral";
  },
): Promise<RuntimeJobRunResult> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/job-run`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        jobId: input.jobId,
        params: input.params,
        timeoutMs: input.timeoutMs,
        tier: input.tier ?? "sandbox",
      }),
    },
    Math.max(DEFAULT_RUNTIME_FETCH_TIMEOUT_MS, (input.timeoutMs ?? 60_000) + 5_000),
  );
  if (!res.ok) {
    const text = await res.text();
    if (res.status === 409) {
      const desktopRequired = parseDesktopRequired(text);
      if (desktopRequired) throw new RuntimeDesktopRequiredError(desktopRequired);
    }
    throw new Error(`Runtime job-run failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return (await res.json()) as RuntimeJobRunResult;
}

/** List jobs from the app owner's git-synced workspace. */
export async function listRuntimeJobs(
  auth: AppRuntimeRouteAuth,
): Promise<{ jobs: RuntimeJobSummary[]; count: number }> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/jobs-list`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
      }),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Runtime jobs-list failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  return (await res.json()) as { jobs: RuntimeJobSummary[]; count: number };
}

/** Fetch one job status from the app owner's git-synced workspace. */
export async function getRuntimeJobStatus(
  auth: AppRuntimeRouteAuth,
  jobId: string,
): Promise<RuntimeJobSummary | null> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/job-status`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        jobId,
      }),
    },
  );
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(
      `Runtime job-status failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  const payload = (await res.json()) as { job: RuntimeJobSummary };
  return payload.job;
}

/** What papr_create_job / papr_update_job send (memory job-save). Omitted fields stay as they are. */
export interface RuntimeJobSpec {
  name?: string;
  description?: string;
  type?: "python" | "node" | "agent";
  command?: string;
  /** Path in the job folder → text; null deletes the file (updates only). */
  files?: Record<string, string | null>;
  inputs?: Array<{ name: string; description?: string; example?: string; required?: boolean }>;
  requirements?: string[];
  requiredKeys?: string[];
  schedule?: { enabled?: boolean; cron?: string } | null;
}

/** Memory's own error (status + its detail), passed back to the caller unchanged. */
export class RuntimeJobAuthoringError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function jobAuthoringPost(auth: AppRuntimeRouteAuth, route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await runtimeFetch(`${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/${route}`, {
    method: "POST",
    headers: runtimeHeaders(auth),
    body: JSON.stringify({ ...runtimeAuthPayload(auth), ...body }),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { detail?: unknown };
      if (typeof parsed.detail === "string") detail = parsed.detail;
    } catch {
      /* not JSON */
    }
    throw new RuntimeJobAuthoringError(detail, res.status >= 500 ? 502 : res.status);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

/** One job's definition and code (owner or team only). */
export function getRuntimeJob(auth: AppRuntimeRouteAuth, jobId: string): Promise<Record<string, unknown>> {
  return jobAuthoringPost(auth, "job-get", { jobId });
}

/** Create (no jobId) or change a job linked to this app (owner or team only). */
export function saveRuntimeJob(auth: AppRuntimeRouteAuth, jobId: string | undefined, spec: RuntimeJobSpec): Promise<Record<string, unknown>> {
  return jobAuthoringPost(auth, "job-save", { ...spec, ...(jobId ? { jobId } : {}) });
}

/**
 * Additive schema change as a migration file on main + its ledger row on the
 * database (memory db-migrate): the same shape as papr_db_create_migration, so
 * desktops pull the file already applied and fresh installs replay it.
 */
export function migrateRuntimeDb(
  auth: AppRuntimeRouteAuth,
  input: { dbId: string; sql: string; name?: string },
): Promise<Record<string, unknown>> {
  return jobAuthoringPost(auth, "db-migrate", { dbId: input.dbId, sql: input.sql, ...(input.name ? { name: input.name } : {}) });
}

/** Desktop gateway alive ping — cloud scheduler defers when heartbeat is fresh. */
export async function sendDesktopHeartbeat(): Promise<void> {
  const { buildDesktopHeartbeatBody } = await import("../syncV3/buildDesktopHeartbeatBody.js");
  const appVersion = process.env.PAPRWORK_APP_VERSION?.trim() || undefined;
  const res = await cloudApiFetch("/v1/cloud/runtime/heartbeat", {
    method: "POST",
    body: buildDesktopHeartbeatBody(appVersion),
    timeoutMs: 15_000,
  });
  if (!res.ok) {
    throw new Error(
      `Desktop heartbeat failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
}

/** One-shot bash on cloud (memory server ephemeral runner). */
export async function runRuntimeBash(
  auth: AppRuntimeRouteAuth,
  input: { command: string; timeoutMs?: number; keyNames?: string[] },
): Promise<RuntimeBashRunResult> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/bash-run`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        command: input.command,
        timeoutMs: input.timeoutMs,
        keyNames: input.keyNames,
      }),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Runtime bash-run failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  const json = (await res.json()) as RuntimeBashRunResult;
  return {
    stdout: json.stdout ?? "",
    stderr: json.stderr ?? "",
    exitCode: json.exitCode ?? 1,
  };
}

import { parseRuntimeSseStream } from "../appAgentChat/parseRuntimeSseStream.js";
import type { GatewayStreamRawEvent } from "../appAgentChat/mapGatewayStreamToAppAgentEvents.js";
import { getServiceSecret } from "../../../core/utils/serviceSecrets.js";

export type RuntimeAppAgentWarmResult =
  | { status: "ready" | "warming"; expiresAt?: string }
  | "unavailable";

/** Pre-warm gateway sandbox for embedded app chat (bubble-open intent). */
export async function warmRuntimeAppAgentChat(
  auth: AppRuntimeRouteAuth,
  input: {
    sessionId: string;
    appId: string;
    subAgentId: string;
    jobId: string;
  },
): Promise<RuntimeAppAgentWarmResult> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/app-agent/warm`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        sessionId: input.sessionId,
        appId: input.appId,
        subAgentId: input.subAgentId,
        jobId: input.jobId,
      }),
    },
  );
  if (res.status === 404) {
    return "unavailable";
  }
  if (!res.ok) {
    throw new Error(
      `Runtime app-agent warm failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  const json = (await res.json()) as { status?: string; expiresAt?: string };
  const status = json.status === "ready" ? "ready" : "warming";
  return {
    status,
    ...(json.expiresAt ? { expiresAt: json.expiresAt } : {}),
  };
}

/**
 * Memory-server SSE for app-agent chat.
 * Memory prepares a Cloud Agent Gateway run and proxies POST /internal/agent/stream.
 */
export async function streamRuntimeAppAgentChat(
  auth: AppRuntimeRouteAuth,
  input: {
    sessionId: string;
    appId: string;
    subAgentId: string;
    userMessage: string;
    prompt: string;
    jobId: string;
    history?: Array<{ role: "user" | "assistant"; content: string }>;
    signal?: AbortSignal;
  },
): Promise<AsyncIterable<GatewayStreamRawEvent>> {
  const res = await fetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/app-agent/stream`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      signal: input.signal,
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        sessionId: input.sessionId,
        appId: input.appId,
        subAgentId: input.subAgentId,
        userMessage: input.userMessage,
        prompt: input.prompt,
        jobId: input.jobId,
        history: input.history,
      }),
    },
  );
  if (res.status === 404) {
    throw new Error(
      "Cloud app assistant streaming is not available on this Papr server. " +
        "Deploy memory-server with /v1/cloud/apps/runtime/app-agent/stream (Cloud Agent Gateway proxy).",
    );
  }
  if (!res.ok) {
    throw new Error(
      `Runtime app-agent stream failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  if (!res.body) {
    throw new Error("Runtime app-agent stream returned empty body");
  }
  return parseRuntimeSseStream(res.body);
}

export interface RuntimeTursoDbChangedInput {
  jobId?: string;
  dbId?: string;
  tursoShortName?: string;
  tables?: string[];
  source?: string;
}

function workspaceLogHostScopePayload(
  hostScope: WorkspaceLogHostScope | undefined,
): Record<string, string> {
  if (!hostScope) {
    return {};
  }
  return {
    orgId: hostScope.orgId,
    ownerUserId: hostScope.ownerUserId,
    appId: hostScope.appId,
  };
}

/** Cloud app host → memory workspace log append (Turso materialization on server). */
export async function appendRuntimeWorkspaceLogEntry(
  auth: AppRuntimeRouteAuth,
  request: WorkspaceLogAppendRequest,
  hostScope?: WorkspaceLogHostScope,
): Promise<WorkspaceLogAppendResponse> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/workspace/log/append`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        ...workspaceLogHostScopePayload(hostScope),
        replicaId: request.replicaId,
        kind: request.kind,
        dbSourceId: request.dbSourceId,
        payload: request.payload,
      }),
    },
  );
  if (!res.ok) {
    throw new Error(
      `Runtime workspace log append failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  return (await res.json()) as WorkspaceLogAppendResponse;
}

/** Cloud app host → memory workspace log append-batch (one round-trip for N row ops). */
export async function appendRuntimeWorkspaceLogBatch(
  auth: AppRuntimeRouteAuth,
  request: WorkspaceLogAppendBatchRequest,
  hostScope?: WorkspaceLogHostScope,
): Promise<WorkspaceLogAppendBatchResponse> {
  const timeoutMs = Math.min(
    180_000,
    45_000 + request.entries.length * 250,
  );
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/workspace/log/append-batch`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        ...workspaceLogHostScopePayload(hostScope),
        replicaId: request.replicaId,
        entries: request.entries.map((entry) => ({
          kind: entry.kind,
          dbSourceId: entry.dbSourceId,
          payload: entry.payload,
        })),
      }),
    },
    timeoutMs,
  );
  if (!res.ok) {
    throw new Error(
      `Runtime workspace log append-batch failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
  return (await res.json()) as WorkspaceLogAppendBatchResponse;
}

/** Record Turso write — memory server bumps workspace sync-index. */
export async function recordRuntimeTursoDbChanged(
  auth: AppRuntimeRouteAuth,
  input: RuntimeTursoDbChangedInput,
): Promise<void> {
  if (!input.jobId?.trim() && !input.dbId?.trim()) {
    return;
  }

  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/runtime/turso-db-changed`,
    {
      method: "POST",
      headers: runtimeHeaders(auth),
      body: JSON.stringify({
        ...runtimeAuthPayload(auth),
        ...(input.jobId ? { jobId: input.jobId } : {}),
        ...(input.dbId ? { dbId: input.dbId } : {}),
        ...(input.tursoShortName ? { tursoShortName: input.tursoShortName } : {}),
        ...(input.tables ? { tables: input.tables } : {}),
        ...(input.source ? { source: input.source } : {}),
      }),
    },
    15_000,
  );

  if (!res.ok) {
    throw new Error(
      `Runtime turso-db-changed failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );
  }
}

export interface RuntimeWebhookVerifyResult {
  grant: string;
  duplicate: boolean;
  inFlight: boolean;
  deliveryId?: string | null;
  orgId: string;
  namespaceId: string;
  userId: string;
  appId: string;
}

/**
 * Ask memory to check a webhook signature. Host key only — the signing secret
 * lives in the publisher's vault and never comes back here.
 * Returns the HTTP status on refusal so the route can mirror it.
 */
export async function verifyRuntimeWebhook(input: {
  namespaceId: string;
  slug: string;
  action: string;
  method: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  body: Buffer;
}): Promise<{ ok: true; result: RuntimeWebhookVerifyResult } | { ok: false; status: number }> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/webhook/verify`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cloud-App-Host-Key": getCloudAppHostKey(),
      },
      body: JSON.stringify({
        namespaceId: input.namespaceId,
        slug: input.slug,
        action: input.action,
        method: input.method,
        headers: input.headers,
        query: input.query,
        bodyB64: input.body.toString("base64"),
      }),
    },
    15_000,
  );
  if (!res.ok) return { ok: false, status: res.status };
  return { ok: true, result: (await res.json()) as RuntimeWebhookVerifyResult };
}

/** Mark the delivery processed (ok) or release it so the sender's retry runs. */
export async function completeRuntimeWebhook(grant: string, ok: boolean): Promise<void> {
  const res = await runtimeFetch(
    `${getMemoryServerBaseUrl()}/v1/cloud/apps/runtime/webhook/complete`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Cloud-App-Host-Key": getCloudAppHostKey(),
      },
      body: JSON.stringify({ grant, ok }),
    },
    10_000,
  );
  if (!res.ok) {
    throw new Error(`Runtime webhook complete failed (${res.status})`);
  }
}
