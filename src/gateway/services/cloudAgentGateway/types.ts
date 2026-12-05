import type { Provider } from "../../../core/types/agents.js";

export interface CloudLinkedSource {
  alias: string;
  dbPath: string;
  tursoShortName: string;
  jobId?: string;
  dbId?: string;
  isolation?: "shared" | "per-user";
  role?: "primary" | "readonly" | "scratch";
}

export interface CloudTursoSource {
  /** Sync state key — job id or registry dbId. */
  syncKey: string;
  dbPath: string;
  databaseShortName: string;
  databaseUrl: string;
  authToken: string;
}

export interface CloudAgentRunRequest {
  orgId: string;
  namespaceId?: string;
  userId: string;
  jobId: string;
  runId: string;
  /**
   * Scheduler slot idempotency (`scheduleState.nextRunAt` ISO). Memory server should
   * send this for cloud scheduled agent jobs so retries reuse the same runId/chatId.
   */
  scheduledDueAt?: string;
  provider: string;
  model?: string;
  /** Per-run parameters from memory / mini-app (merged into prompt via AgentJobExecutor). */
  runtimeParams?: Record<string, string>;
  /** @deprecated Gateway builds prompt from cloned job via AgentJobExecutor — do not send from memory. */
  prompt?: string;
  paprApiKey: string;
  allowedToolIds?: string[];
  maxTurns?: number;
  /** Full namespace workspace clone URL (workspaceScope=namespace). */
  repoCloneUrl?: string;
  repoToken: string;
  repoBranch?: string;
  /**
   * namespace — full Papr workspace repo (Papr Web, desktop-parity).
   * app — per-app Sync V3 repo only + Mongo scaffold (embedded app-agent chat).
   */
  workspaceScope?: "namespace" | "app";
  appId?: string;
  appRepoOwner?: string;
  appRepoName?: string;
  /** Repo-relative paths → UTF-8 contents (e.g. data/jobs.json) written after materialize. */
  scaffoldFiles?: Record<string, string>;
  /** Linked mini-app sources from memory prepare (metadata). */
  linkedSources?: CloudLinkedSource[];
  /** @deprecated Prefer tursoSources from job writeDbIds + app linked sources. */
  primaryTursoShortName?: string;
  /** All Turso replicas to pull/push at run bookends (writeDbIds + linked registry DBs). */
  tursoSources?: CloudTursoSource[];
  /** @deprecated Prefer tursoSources — legacy single-source creds. */
  turso?: {
    jobId: string;
    /** Turso short name (j-{jobId8}, d-{dbId8}, or per-user suffix). */
    databaseShortName?: string;
    databaseUrl: string;
    authToken: string;
  };
  llmAuth: {
    authType: "oauth" | "apiKey";
    token: string;
    provider: string;
    /** No usable vault key: token is the user's Papr API key, calls go through the Papr AI proxy. */
    usePaprProxy?: boolean;
  };
  /** User vault keys from GCP Secret Manager (memory server) — injected into process.env for bash/run_job */
  vaultKeys?: Record<string, string>;
  /**
   * Stable id for workspace reuse (app-agent chat session).
   * When set, disk path uses /tmp/papr-cloud-session/{id}/ instead of per-runId.
   */
  workspaceSessionId?: string;
  /**
   * Where app code edits from this run may go (set by memory from the caller's
   * role, already resolved by validate_access — no extra lookup here).
   *   main     — Maintainer / Admin: debounced push to the live app (default)
   *   proposal — Contributor: edits stay in the sandbox; never pushed to main
   *   none     — Viewer: code-editing tools are already removed
   * Undefined (older memory servers) = main.
   */
  appCodePush?: "main" | "proposal" | "none";
  callerRole?: string;
  /** After stream completes, keep cloned workspace on disk for follow-up turns. */
  keepWorkspaceWarm?: boolean;
}

export interface CloudAgentRunResponse {
  exitCode: number;
  output: string;
  error?: string;
  chatId: string;
  /** Provider whose sign-in was refused; the run finished on Papr credits. */
  llmAuthExpired?: string;
}

export interface CloudProviderAuthResolution {
  provider: Provider;
  authType: "oauth" | "apiKey";
  token: string;
  usePaprProxy?: boolean;
}

export interface CloudAgentSessionBeginResponse {
  status: "ready" | "warming";
  sessionId: string;
  expiresAt: string;
}

/** Idle TTL for warm gateway workspaces (matches AppAgentChatWarmCoordinator). */
export const CLOUD_AGENT_SESSION_TTL_MS = 15 * 60 * 1000;

/** Max warm sessions kept per gateway instance before LRU eviction. */
export const CLOUD_AGENT_SESSION_MAX_ENTRIES = 50;
