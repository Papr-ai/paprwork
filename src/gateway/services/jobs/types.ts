import type { JobExecutionCapability } from "./executionCapability.js";

export type JobType =
  | "shell"
  | "bash"
  | "node"
  | "python"
  | "swift"
  | "agent"
  | "subagent";

export type JobStatus =
  | "pending"
  | "running"
  | "waiting_permission"
  | "completed"
  | "failed"
  | "cancelled";

/** Lightweight summary for workspace-switch preflight and stop-all. */
export interface ActiveJobSummary {
  id: string;
  name: string;
  type: JobType;
  status: JobStatus;
}

/**
 * One run input of a job: a param callers pass to run it (papr_run_job params,
 * runJob params, run_job params). Delivered to the job as an env var.
 */
export interface JobInputSpec {
  /** Env var name, e.g. COMPANY. */
  name: string;
  /** One plain sentence: what to pass. */
  description?: string;
  /** false when the job runs fine without it. Default true. */
  required?: boolean;
  /** Example value, e.g. "acme.com". */
  example?: string;
}

export interface JobRecord {
  id: string;
  name: string;
  /** One line: what the job does and what it produces. Shown to agents and MCP clients (Claude, ChatGPT). */
  description?: string;
  /** Run inputs callers pass as params. Script jobs read them with os.environ / process.env. */
  inputs?: JobInputSpec[];
  type: JobType;
  status: JobStatus;
  /** Mini-app UUIDs this job belongs to (from list_apps). At least one required on create. */
  appIds: string[];
  /** Registry dbIds this job may mutate (from create_database). Omit for scratch-only jobs. */
  writeDbIds?: string[];
  /** Free-form folder label for grouping related jobs (e.g. "ingestion", "reporting"). Agent-assigned. */
  folder?: string;
  command?: string;
  /** Custom API key names from Settings to inject as child-process env vars. */
  requiredKeys?: string[];
  requirements?: string[];
  /**
   * Platform browser (CDP) setup for jobs whose requirements need it (e.g. linkedin-api).
   * "required" (default): a setup failure fails the run before the script starts.
   * "best-effort": the failure is logged and passed to the script as PAPR_PLATFORM_CDP_ERROR, and the
   * run continues — for multi-source jobs that report each source separately (Focus trackers).
   */
  platformCdp?: "required" | "best-effort";
  dependsOn?: JobDependency[];
  /** Job IDs this job calls at runtime via /api/jobs/run (for visualization only - not enforced) */
  runtimeCalls?: string[];
  retries?: JobRetryPolicy;
  deliver?: JobDelivery;
  retentionDays?: number;
  schedule?: JobSchedule;
  scheduleState?: JobScheduleState;
  subAgentId?: string;
  delegatedBy?: string;
  delegationTask?: string;
  delegationContext?: string;
  outputMode?: JobOutputMode;
  outputSchema?: Record<string, unknown>;
  maxTurns?: number;
  memoryPolicy?: JobMemoryPolicy;
  reportChatId?: string;
  /** Provider for agent/subagent jobs (e.g. "openai", "anthropic", "ollama"). Overrides default. */
  provider?: string;
  /** Model ID for agent/subagent jobs (e.g. "gpt-5.4", "claude-sonnet-4-5"). Overrides default. */
  model?: string;
  /**
   * Scheduled execution placement when cloud sync is on.
   * Default (unset): local-preferred — desktop when awake, cloud when asleep.
   */
  executionCapability?: JobExecutionCapability;
  /**
   * Why this job only runs on desktop (e.g. "Uses your Chrome"). Shown on the
   * cloud "Open in Papr Work" card and to agents. Set by desktopOnlyAssessment.
   */
  localOnlyReason?: string;
  /** True when local-only was set automatically from the code (not chosen by a person). */
  localOnlyAuto?: boolean;
  /** Execution recipe configuration — enables quality evaluation of runs */
  recipe?: RecipeConfig;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
  /** Set once per runJobWithDependencies session — stale reconcile anchor (not reset on retry). */
  runSessionStartedAt?: string;
  completedAt?: string;
  exitCode?: number;
  error?: string;
  // Execution tracking enhancements
  currentExecutionId?: string;
  lastExecutionId?: string;
  currentAttempt?: number;
  maxAttempts?: number;
  nextRetryAt?: string;
  /** Captured stdout from the last completed run (capped at 32KB). Available via WebSocket and wait:true response. */
  lastOutput?: string;
  /** Where the most recent run executed (desktop vs cloud). Runtime-only — not in git. */
  lastRunSource?: string;
  /** When status is waiting_permission, lists the API key names awaiting user approval. */
  waitingPermissionKeys?: string[];
  /** When status is waiting_permission, high-frequency agent schedule awaiting user approval. */
  waitingScheduleRisk?: JobScheduleRiskPending;
  /** Latest recipe evaluation result (summary — full results in evaluations/ dir) */
  lastEvaluation?: RecipeEvaluationSummary;
}

export interface CreateJobInput {
  name: string;
  description?: string;
  inputs?: JobInputSpec[];
  type: JobType;
  /** Mini-app UUID(s) this job belongs to. Required — use ['__standalone__'] for orphan jobs. */
  appIds: string[];
  /** Registry dbIds this job writes to. Required when persisting data apps consume. */
  writeDbIds?: string[];
  folder?: string;
  command?: string;
  /** Custom API key names from Settings to inject as child-process env vars. */
  requiredKeys?: string[];
  requirements?: string[];
  /**
   * Platform browser (CDP) setup for jobs whose requirements need it (e.g. linkedin-api).
   * "required" (default): a setup failure fails the run before the script starts.
   * "best-effort": the failure is logged and passed to the script as PAPR_PLATFORM_CDP_ERROR, and the
   * run continues — for multi-source jobs that report each source separately (Focus trackers).
   */
  platformCdp?: "required" | "best-effort";
  dependsOn?: JobDependency[];
  /** Job IDs this job calls at runtime via /api/jobs/run (for visualization - shows dashed arrows in graph) */
  runtimeCalls?: string[];
  retries?: JobRetryPolicy;
  deliver?: JobDelivery;
  retentionDays?: number;
  schedule?: JobSchedule;
  subAgentId?: string;
  delegatedBy?: string;
  delegationTask?: string;
  delegationContext?: string;
  outputMode?: JobOutputMode;
  outputSchema?: Record<string, unknown>;
  maxTurns?: number;
  memoryPolicy?: JobMemoryPolicy;
  reportChatId?: string;
  /** Provider for agent/subagent jobs (e.g. "openai", "anthropic", "ollama"). Overrides default. */
  provider?: string;
  /** Model ID for agent/subagent jobs (e.g. "gpt-5.4", "claude-sonnet-4-5"). Overrides default. */
  model?: string;
  executionCapability?: JobExecutionCapability;
  /** Execution recipe configuration — enables quality evaluation of runs */
  recipe?: RecipeConfig;
  useCheckpointTemplate?: boolean;
}

export type { JobExecutionCapability } from "./executionCapability.js";

// ─── Job Graph ────────────────────────────────────────────────────────────────

export interface JobGraphAppLink {
  name: string;
  jobIds: string[];
}

export interface JobGraphEdge {
  from: string;
  to: string;
  onStatus: "completed" | "failed";
  /** True if this is a runtime call (dashed arrow), false/undefined if dependency (solid arrow) */
  isRuntimeCall?: boolean;
  /** True if the child job auto-triggers when the parent reaches onStatus */
  autoTrigger?: boolean;
}

export interface JobGraph {
  version: 1;
  updatedAt: string;
  /** folder name → job IDs in that folder */
  folders: Record<string, string[]>;
  /** app ID → { name, jobIds } from job.appIds (+ data-sources fallback) */
  appLinks: Record<string, JobGraphAppLink>;
  edges: JobGraphEdge[];
}

export interface JobDependency {
  jobId: string;
  onStatus: "completed" | "failed";
  /** When true, this job is automatically triggered when the dependency reaches `onStatus`. */
  autoTrigger?: boolean;
}

export interface JobRetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

export interface JobDelivery {
  channel: "chat";
  targetId: string;
}

export type JobOutputMode = "natural" | "structured";
export type JobMemoryPolicy = "none" | "summary" | "full";

export interface JobSchedule {
  enabled: boolean;
  cron?: string;
  /** IANA timezone for cron evaluation (e.g. "America/Los_Angeles"). Omit for local default behavior. */
  timezone?: string;
  intervalMs?: number;
  atTime?: string;
  catchUpMissed?: boolean;
  /** Set when user approves a high-frequency agent schedule (≤30 min). */
  highFrequencyAcknowledgedAt?: string;
}

export interface JobScheduleState {
  nextRunAt?: string;
  lastScheduledRunAt?: string;
  lastTriggeredAt?: string;
  // Idempotency tracking for scheduled runs
  currentIdempotencyKey?: string;
  lastIdempotencyKey?: string;
  /** Scheduled slot waiting for user to approve high-frequency agent schedule. */
  pendingDueAtForApproval?: string;
  /**
   * Runs in a row that failed for a reason retrying cannot fix (bad config, a
   * missing database, a revoked credential). Counted so a misconfigured job
   * stops burning a slot every interval forever; reset by a successful run.
   */
  consecutivePermanentFailures?: number;
  /** Why scheduling was switched off automatically, for the UI to surface. */
  parkedReason?: string;
  parkedAt?: string;
}

export interface JobScheduleRiskPending {
  intervalMinutes: number;
  runsPerDay: number;
  message: string;
}

// ─── Execution Recipes ───────────────────────────────────────────────────────

/** Configuration for a job's execution recipe (stored in job.json) */
export interface RecipeConfig {
  /** Whether the recipe is active and should be used for evaluation */
  enabled: boolean;
  /** Automatically evaluate runs against the recipe on completion */
  autoEvaluate?: boolean;
  /** Minimum overall score (0-1) to consider a run as passing */
  passThreshold?: number;
  /** Provider for the evaluator agent (defaults to job's provider or system default) */
  evaluatorProvider?: string;
  /** Model for the evaluator agent (defaults to job's model or system default) */
  evaluatorModel?: string;
}

/** Compact evaluation summary stored on the job record */
export interface RecipeEvaluationSummary {
  runId: string;
  score: number;
  passed: boolean;
  timestamp: string;
}

/** A single criterion evaluation result */
export interface RecipeEvalCriterion {
  name: string;
  score: number;
  weight: number;
  passed: boolean;
  notes: string;
}

/** Full evaluation result for a single run */
export interface RecipeEvaluation {
  runId: string;
  jobId: string;
  timestamp: string;
  overallScore: number;
  passed: boolean;
  criteria: RecipeEvalCriterion[];
  summary: string;
  antiPatternViolations: string[];
  edgeCasesHandled: string[];
  evaluatorModel: string;
  durationMs: number;
}
