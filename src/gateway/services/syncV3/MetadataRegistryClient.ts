/**
 * Dual-write namespace metadata registries to Mongo (Phase 4.6).
 * Failures are queued in metadataOutbox for heartbeat retry.
 */

import {
  cloudApiFetch,
  getMemoryServerBaseUrl,
} from "../../utils/cloudApiClient.js";
import {
  appendCloudActingUserQuery,
  mergeCloudActingUserBody,
} from "../../utils/cloudActingUser.js";
import { getPaprApiKey } from "../../utils/keyResolver.js";
import type { CloudAppMetaFile } from "../cloudSync/cloudAppMeta.js";
import type { DatabasesRegistryFile } from "../DatabaseRegistryService.js";
import type { JobConfigSlice } from "../jobs/jobRuntimeFields.js";
import type { SubAgentConfigSlice } from "../subagents/subAgentMetadataSlice.js";
import { enqueueMetadataOutboxEntry, flushMetadataOutbox } from "./metadataOutbox.js";
import { setLastRegistryUploadError } from "./registryUploadDiagnostics.js";

export interface MetadataUpsertResponse {
  accepted: boolean;
  source?: string;
}

export async function uploadJobsIndexToCloudDirect(
  jobs: JobConfigSlice[],
  updatedAt: string,
): Promise<boolean> {
  const apiKey = await getPaprApiKey();
  if (!apiKey) {
    return false;
  }

  const res = await cloudApiFetch("/v1/cloud/metadata/jobs", {
    method: "PUT",
    body: { jobs, updatedAt },
    timeoutMs: 15_000,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`jobs index upload failed (${res.status}): ${text.slice(0, 120)}`);
  }
  const body = (await res.json()) as MetadataUpsertResponse;
  return body.accepted !== false;
}

/**
 * The cloud jobs index (Mongo): every job this user has, including ones made in
 * the cloud (Claude via MCP, cloud Pen) that this computer never saw. Null when
 * signed out or the server has no index yet.
 */
export async function fetchJobsIndexFromCloudDirect(): Promise<JobConfigSlice[] | null> {
  if (!(await getPaprApiKey())) {
    return null;
  }
  const res = await metadataRegistryFetchWithKey("/v1/cloud/metadata/jobs", {
    method: "GET",
    timeoutMs: 15_000,
  });
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`jobs index fetch failed (${res.status}): ${text.slice(0, 120)}`);
  }
  const body = (await res.json()) as { jobs?: unknown };
  return Array.isArray(body.jobs) ? (body.jobs as JobConfigSlice[]) : [];
}

export async function uploadDatabasesRegistryToCloudDirect(
  registry: DatabasesRegistryFile,
  updatedAt: string,
  options?: { timeoutMs?: number },
): Promise<boolean> {
  const apiKey = await getPaprApiKey();
  if (!apiKey) {
    return false;
  }

  const { sanitizeDatabasesRegistryForCloudExport } = await import(
    "../databaseRegistryTombstonePolicy.js"
  );
  const { registry: sanitized, strippedDbIds } =
    sanitizeDatabasesRegistryForCloudExport(registry);
  if (strippedDbIds.length > 0) {
    console.warn(
      "[MetadataRegistry] Stripped unauthorized database tombstone(s) from cloud upload:",
      strippedDbIds.join(", "),
    );
  }

  const res = await cloudApiFetch("/v1/cloud/metadata/databases", {
    method: "PUT",
    body: { registry: sanitized, updatedAt },
    timeoutMs: options?.timeoutMs ?? 15_000,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `databases registry upload failed (${res.status}): ${text.slice(0, 120)}`,
    );
  }
  const body = (await res.json()) as MetadataUpsertResponse;
  return body.accepted !== false;
}

export async function uploadAppRuntimeMetaToCloudDirect(
  appId: string,
  meta: CloudAppMetaFile,
): Promise<boolean> {
  const apiKey = await getPaprApiKey();
  if (!apiKey) {
    return false;
  }

  const res = await cloudApiFetch(
    `/v1/cloud/metadata/apps/${encodeURIComponent(appId)}/runtime-meta`,
    {
      method: "PUT",
      body: {
        schemaVersion: meta.schemaVersion,
        distRevision: meta.distRevision,
        requiredSchemaVersion: meta.requiredSchemaVersion,
        updatedAt: meta.updatedAt ?? new Date().toISOString(),
      },
      timeoutMs: 15_000,
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `app runtime meta upload failed (${res.status}): ${text.slice(0, 120)}`,
    );
  }
  const body = (await res.json()) as MetadataUpsertResponse;
  return body.accepted !== false;
}

export async function uploadAppRuntimeMetaToCloud(
  appId: string,
  meta: CloudAppMetaFile,
): Promise<boolean> {
  try {
    const ok = await uploadAppRuntimeMetaToCloudDirect(appId, meta);
    if (!ok) {
      await enqueueMetadataOutboxEntry({
        kind: "app-runtime-meta",
        updatedAt: meta.updatedAt ?? new Date().toISOString(),
        appId,
        appRuntimeMeta: meta,
      });
    }
    return ok;
  } catch (err) {
    console.warn(
      "[MetadataRegistry] app runtime meta upload error:",
      (err as Error).message.slice(0, 120),
    );
    await enqueueMetadataOutboxEntry({
      kind: "app-runtime-meta",
      updatedAt: meta.updatedAt ?? new Date().toISOString(),
      appId,
      appRuntimeMeta: meta,
    });
    return false;
  }
}

export async function uploadJobsIndexToCloud(
  jobs: JobConfigSlice[],
  updatedAt: string,
): Promise<boolean> {
  try {
    const ok = await uploadJobsIndexToCloudDirect(jobs, updatedAt);
    if (!ok) {
      await enqueueMetadataOutboxEntry({ kind: "jobs", updatedAt, jobs });
    }
    return ok;
  } catch (err) {
    console.warn(
      "[MetadataRegistry] jobs index upload error:",
      (err as Error).message.slice(0, 120),
    );
    await enqueueMetadataOutboxEntry({ kind: "jobs", updatedAt, jobs });
    return false;
  }
}

export async function uploadDatabasesRegistryToCloud(
  registry: DatabasesRegistryFile,
  updatedAt: string,
  options?: { timeoutMs?: number },
): Promise<boolean> {
  try {
    const ok = await uploadDatabasesRegistryToCloudDirect(
      registry,
      updatedAt,
      options,
    );
    if (!ok) {
      setLastRegistryUploadError(
        "server did not accept the registry, or no Papr login/API key",
      );
      await enqueueMetadataOutboxEntry({ kind: "databases", updatedAt, registry });
    } else {
      setLastRegistryUploadError(null);
    }
    return ok;
  } catch (err) {
    console.warn(
      "[MetadataRegistry] databases registry upload error:",
      (err as Error).message.slice(0, 120),
    );
    setLastRegistryUploadError((err as Error).message);
    await enqueueMetadataOutboxEntry({ kind: "databases", updatedAt, registry });
    return false;
  }
}

export async function retryPendingMetadataUploads(): Promise<void> {
  const result = await flushMetadataOutbox();
  if (result.flushed > 0) {
    console.log(
      `[MetadataRegistry] Flushed ${result.flushed} queued metadata upload(s)`,
    );
  }
}

async function resolveMetadataApiKey(apiKey?: string): Promise<string | null> {
  const key = apiKey?.trim() || (await getPaprApiKey());
  return key?.trim() ? key.trim() : null;
}

async function metadataRegistryFetchWithKey(
  cloudPath: string,
  opts: {
    method?: string;
    body?: unknown;
    apiKey?: string;
    timeoutMs?: number;
  } = {},
): Promise<Response> {
  const apiKey = await resolveMetadataApiKey(opts.apiKey);
  if (!apiKey) {
    throw new Error("PAPR_API_KEY not configured. Login with Papr first.");
  }

  const timeoutMs = opts.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const method = opts.method ?? "GET";
  const pathWithActingUser =
    method === "GET" || method === "HEAD"
      ? appendCloudActingUserQuery(cloudPath)
      : cloudPath;

  try {
    const headers: Record<string, string> = {
      "X-API-Key": apiKey,
      Accept: "application/json",
    };
    const init: RequestInit = {
      method,
      headers,
      signal: controller.signal,
    };
    if (opts.body !== undefined && method !== "GET" && method !== "HEAD") {
      headers["Content-Type"] = "application/json";
      // Without external_user_id the server falls back to the API key's user,
      // so a namespace key filed every desktop's index under one user and the
      // publisher's Mongo row never existed (cloud runs then hit GitHub).
      const body =
        typeof opts.body === "object" && opts.body !== null && !Array.isArray(opts.body)
          ? mergeCloudActingUserBody(opts.body as Record<string, unknown>)
          : opts.body;
      init.body = JSON.stringify(body);
    }
    return await fetch(`${getMemoryServerBaseUrl()}${pathWithActingUser}`, init);
  } finally {
    clearTimeout(timer);
  }
}

export interface SubAgentsIndexResponse {
  profiles: SubAgentConfigSlice[];
  source: string;
  count: number;
}

export async function uploadSubAgentsIndexToCloudDirect(
  profiles: SubAgentConfigSlice[],
  updatedAt: string,
  apiKey?: string,
): Promise<boolean> {
  if (!(await resolveMetadataApiKey(apiKey))) {
    return false;
  }

  const res = await metadataRegistryFetchWithKey("/v1/cloud/metadata/subagents", {
    method: "PUT",
    body: { profiles, updatedAt },
    apiKey,
    timeoutMs: 15_000,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `subagents index upload failed (${res.status}): ${text.slice(0, 120)}`,
    );
  }
  const body = (await res.json()) as MetadataUpsertResponse;
  return body.accepted !== false;
}

export async function fetchSubAgentsIndexFromCloudDirect(
  apiKey?: string,
): Promise<SubAgentConfigSlice[] | null> {
  if (!(await resolveMetadataApiKey(apiKey))) {
    return null;
  }

  const res = await metadataRegistryFetchWithKey("/v1/cloud/metadata/subagents", {
    method: "GET",
    apiKey,
    timeoutMs: 15_000,
  });
  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `subagents index fetch failed (${res.status}): ${text.slice(0, 120)}`,
    );
  }
  const body = (await res.json()) as SubAgentsIndexResponse;
  return Array.isArray(body.profiles) ? body.profiles : [];
}

export async function uploadSubAgentsIndexToCloud(
  profiles: SubAgentConfigSlice[],
  updatedAt: string,
): Promise<boolean> {
  try {
    const ok = await uploadSubAgentsIndexToCloudDirect(profiles, updatedAt);
    if (!ok) {
      await enqueueMetadataOutboxEntry({
        kind: "subagents",
        updatedAt,
        subagents: profiles,
      });
    }
    return ok;
  } catch (err) {
    console.warn(
      "[MetadataRegistry] subagents index upload error:",
      (err as Error).message.slice(0, 120),
    );
    await enqueueMetadataOutboxEntry({
      kind: "subagents",
      updatedAt,
      subagents: profiles,
    });
    return false;
  }
}
