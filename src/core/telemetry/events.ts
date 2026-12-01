/**
 * Amplitude Event Definitions
 * Central registry of all tracked events with their properties
 */

import type {
  JobAgentKind,
  JobRunTelemetryDimensions,
} from "./jobRunTelemetry.js";

// ============================================
// Event Names (Centralized)
// ============================================

export const TelemetryEvents = {
  // Lifecycle Events
  APP_STARTED: "paprwork_app_started",
  APP_QUIT: "paprwork_app_quit",
  SYSTEM_SUSPEND: "paprwork_system_suspend",
  SYSTEM_RESUME: "paprwork_system_resume",
  WINDOW_FOCUSED: "paprwork_window_focused",
  WINDOW_MINIMIZED: "paprwork_window_minimized",

  // Onboarding Events
  ONBOARDING_STARTED: "paprwork_onboarding_started",
  ONBOARDING_STEP_VIEWED: "paprwork_onboarding_step_viewed",
  ONBOARDING_STEP_COMPLETED: "paprwork_onboarding_step_completed",
  ONBOARDING_COMPLETED: "paprwork_onboarding_completed",
  ONBOARDING_SKIPPED: "paprwork_onboarding_skipped",
  ONBOARDING_INTENT_SELECTED: "paprwork_onboarding_intent_selected",
  ONBOARDING_OPEN_MODELS: "paprwork_onboarding_open_models",

  // Activation Events (PLG funnel)
  ACTIVATION_MODEL_CONNECTED: "paprwork_activation_model_connected",
  ACTIVATION_FIRST_CHAT_SENT: "paprwork_activation_first_chat_sent",
  ACTIVATION_FIRST_RESULT_CREATED: "paprwork_activation_first_result_created",
  ACTIVATION_RESULT_INSPECTED: "paprwork_activation_result_inspected",
  ACTIVATION_REPEAT_VALUE: "paprwork_activation_repeat_value",
  PAPR_LOGIN_STARTED: "paprwork_papr_login_started",
  PAPR_LOGIN_STEP: "paprwork_papr_login_step",
  PAPR_LOGIN_COMPLETED: "paprwork_papr_login_completed",
  PAPR_LOGIN_FAILED: "paprwork_papr_login_failed",

  OPENAI_OAUTH_STEP: "paprwork_openai_oauth_step",
  OPENAI_OAUTH_COMPLETED: "paprwork_openai_oauth_completed",
  OPENAI_OAUTH_FAILED: "paprwork_openai_oauth_failed",
  CLAUDE_OAUTH_STEP: "paprwork_claude_oauth_step",
  CLAUDE_OAUTH_COMPLETED: "paprwork_claude_oauth_completed",
  CLAUDE_OAUTH_FAILED: "paprwork_claude_oauth_failed",

  // Chat Events
  CHAT_CREATED: "paprwork_chat_created",
  MESSAGE_SENT: "paprwork_message_sent",
  /** Canonical recurring activity: a visible user-authored message accepted by the gateway. */
  USER_MESSAGE_SENT: "paprwork_user_message_sent",
  MESSAGE_RECEIVED: "paprwork_message_received",
  CHAT_DELETED: "paprwork_chat_deleted",
  CHAT_RENAMED: "paprwork_chat_renamed",
  MODEL_CHANGED: "paprwork_model_changed",

  /** One rollup per assistant turn — numeric only, no content. */
  AGENT_TURN_COMPLETED: "paprwork_agent_turn_completed",

  // Tool Usage Events
  TOOL_CALLED: "paprwork_tool_called",
  BASH_COMMAND_EXECUTED: "paprwork_bash_command_executed",
  FILE_READ: "paprwork_file_read",
  FILE_WRITTEN: "paprwork_file_written",
  BROWSER_ACTION: "paprwork_browser_action",

  // Job Events
  JOB_CREATED: "paprwork_job_created",
  JOB_COMPLETED: "paprwork_job_completed",
  JOB_FAILED: "paprwork_job_failed",
  JOB_EDITED: "paprwork_job_edited",
  JOB_DELETED: "paprwork_job_deleted",
  SCHEDULER_JOB_TRIGGERED: "paprwork_scheduler_job_triggered",
  SCHEDULER_JOB_FAILED: "paprwork_scheduler_job_failed",

  // Mini-App Events
  APP_CREATED: "paprwork_app_created",
  APP_OPENED: "paprwork_app_opened",
  APP_CLOSED: "paprwork_app_closed",
  APP_PUBLISHED: "paprwork_app_published",
  CLOUD_PROPOSE_FAILED: "paprwork_cloud_propose_failed",
  APP_EDITED: "paprwork_app_edited",
  APP_DELETED: "paprwork_app_deleted",
  HOME_APP_SET: "paprwork_home_app_set",

  // Plan Events
  PLAN_CREATED: "paprwork_plan_created",
  PLAN_STEP_COMPLETED: "paprwork_plan_step_completed",
  PLAN_COMPLETED: "paprwork_plan_completed",
  PLAN_DELETED: "paprwork_plan_deleted",

  // Daily Do Execution Events (A/B: with-memory vs without-memory)
  DAILY_DO_EXECUTION_STARTED: "daily_do_execution_started",
  DAILY_DO_EXECUTION_COMPLETED: "daily_do_execution_completed",
  DAILY_DO_CONTEXT_ASSEMBLED: "daily_do_context_assembled",
  DAILY_DO_QUALITY_SCORED: "daily_do_quality_scored",

  // Settings Events
  SETTINGS_OPENED: "paprwork_settings_opened",
  PROVIDER_CONFIGURED: "paprwork_provider_configured",
  TELEMETRY_TOGGLED: "paprwork_telemetry_toggled",
  THEME_CHANGED: "paprwork_theme_changed",
  DEFAULT_MODEL_CHANGED: "paprwork_default_model_changed",

  // Community App Events
  COMMUNITY_APP_PREVIEWED: "paprwork_community_app_previewed",
  COMMUNITY_APP_INSTALLED: "paprwork_community_app_installed",

  // Error Events
  ERROR_OCCURRED: "paprwork_error_occurred",
  API_ERROR: "paprwork_api_error",
  JOB_ERROR: "paprwork_job_error",

  // Performance Events
  SLOW_OPERATION: "paprwork_slow_operation",
  DATABASE_QUERY_SLOW: "paprwork_database_query_slow",
  WEBSOCKET_LATENCY: "paprwork_websocket_latency",

  // Sync V3 cutover metrics (Phase 0 — auto-rollback triggers)
  SYNC_V3_METRIC: "paprwork_sync_v3_metric",

  // Plan A: the @tursodatabase/sync worker child died (native panic). Gateway survived.
  TURSO_SYNC_WORKER_CRASH: "paprwork_turso_sync_worker_crash",

  // Features since v2.7.10 (counts and labels only: no message text, phone numbers or names)
  /** Claude / ChatGPT connector: a session started (cloud app host). */
  MCP_CONNECTED: "paprwork_mcp_connected",
  /** Claude / ChatGPT connector: one tool call, with client, tool and outcome. */
  MCP_TOOL_CALLED: "paprwork_mcp_tool_called",
  /** Settings › Connectors › Texting: connect opened, verified, QR shown, Messages opened. */
  TEXTING_STEP: "paprwork_texting_step",
  /** papr.notify from an app (to you or to teammates). */
  APP_NOTIFY_SENT: "paprwork_app_notify_sent",
  /** A notification was clicked, muted, or an app action button pressed. */
  NOTIFICATION_ACTION: "paprwork_notification_action",
  /** New chat screen: Connect tools pill, Apps pill, Discover/Your apps/Team cards. */
  NEW_CHAT_HOME_ACTION: "paprwork_new_chat_home_action",
  /** Brand: a change confirmed, undone or dismissed; a steward suggestion added or resolved. */
  BRAND_CHANGE: "paprwork_brand_change",
  /** Get updates wrote linked-job files (or held them as conflicts). */
  APP_PULL_JOBS: "paprwork_app_pull_jobs",
} as const;

// ============================================
// Event Property Interfaces
// ============================================

export interface BaseEventProperties {
  // Common properties added to all events
  client?: string;
  app_version?: string;
  platform?: string;
}

export interface AppStartedProperties extends BaseEventProperties {
  first_launch?: boolean;
  providers_configured?: string[]; // ["anthropic", "openai"]
  days_since_install?: number;
  has_papr?: boolean;
}

export interface OnboardingStepProperties extends BaseEventProperties {
  step_number: number;
  step_name: string;
}

export interface OnboardingCompletedProperties extends BaseEventProperties {
  time_spent_seconds: number;
  steps_completed: number;
}

export interface PaprLoginStartedProperties extends BaseEventProperties {
  mode: "login" | "signup";
  source?: "auth_wall" | "settings" | "unknown";
}

export interface PaprLoginCompletedProperties extends BaseEventProperties {
  mode?: "login" | "signup";
  source?: "auth_wall" | "settings" | "unknown";
}

export interface PaprLoginFailedProperties extends BaseEventProperties {
  error: string;
  mode?: "login" | "signup";
  source?: "auth_wall" | "settings" | "unknown";
  stage?: "start" | "callback";
}

export interface PaprLoginStepEventProperties extends BaseEventProperties {
  step: string;
  mode?: "login" | "signup";
  source?: "auth_wall" | "settings" | "unknown";
  error?: string;
  duration_ms?: number;
  deep_link_ready?: boolean;
  pending_count?: number;
  has_code?: boolean;
  has_state?: boolean;
  gateway_switch_success?: boolean;
  needs_org?: boolean;
  needs_namespace?: boolean;
  stage?: "form" | "provisioning";
}

export interface OAuthProviderStepEventProperties extends BaseEventProperties {
  step: string;
  source?: "settings" | "onboarding" | "unknown";
  error?: string;
  duration_ms?: number;
  stage?: "start" | "callback" | "paste" | "provisioning";
  flow_source?: "keychain" | "browser" | "terminal" | "paste";
  terminal_opened?: boolean;
  has_code?: boolean;
  has_state?: boolean;
}

export interface OAuthProviderCompletedProperties extends BaseEventProperties {
  source?: "settings" | "onboarding" | "unknown";
  flow_source?: "keychain" | "browser" | "terminal" | "paste";
  duration_ms?: number;
}

export interface OAuthProviderFailedProperties extends BaseEventProperties {
  error: string;
  source?: "settings" | "onboarding" | "unknown";
  stage?: "start" | "callback" | "paste" | "provisioning";
  duration_ms?: number;
}

export interface MessageSentProperties extends BaseEventProperties {
  message_length: number;
  has_attachments: boolean;
  model: string;
  provider: string;
}

export interface MessageReceivedProperties extends BaseEventProperties {
  response_time_ms: number;
  token_count?: number;
  cost?: number;
  model: string;
  provider: string;
}

export interface ModelChangedProperties extends BaseEventProperties {
  from_model: string;
  to_model: string;
  provider: string;
}

export interface ToolCalledProperties extends BaseEventProperties {
  tool_name: string;
  success: boolean;
  duration_ms: number;
  error_message?: string;
}

/**
 * A finished assistant turn, as counts and ratios.
 *
 * A turn is the unit that costs money — every step within it re-sends the whole
 * context — so this is the grain at which efficiency is comparable across
 * users. `paprwork_tool_called` already covers individual calls, and at
 * thousands of calls per chat it is the wrong grain for that question.
 *
 * Deliberately carries no message content, tool arguments, file paths, or tool
 * names. Everything here is a number.
 */
export interface AgentTurnCompletedProperties extends BaseEventProperties {
  chat_id: string;
  model: string;
  provider: string;
  auth_type: string;

  steps: number;
  tool_calls: number;
  /**
   * Tool calls per step — how wide each round-trip was. Steps are the billed
   * unit (each re-sends the whole context), so this separates a turn that did a
   * lot of work from one that merely took a lot of trips, and it is the metric
   * the batching guidance moves.
   */
  tool_calls_per_step: number | null;
  /**
   * The interventions on the two numbers above, so a change in either can be
   * attributed. A turn whose width rose on its own and one that was nudged four
   * times are otherwise indistinguishable, and a deferral that turns out to
   * cost discovery round-trips would look like a width regression.
   */
  width_nudges_issued: number;
  deferred_tool_count: number;
  deferred_tool_tokens: number;
  duration_ms: number;

  prompt_tokens: number;
  completion_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;

  /** Truncation behaviour, so a policy change is measurable. */
  compaction_runs: number;
  compaction_skips: number;
  stale_truncated: number;
  stale_inline: number;

  /** The recovery loop, directly. */
  recovery_fetches: number;
  redundant_recoveries: number;
  redundant_recovery_rate: number | null;

  peak_context_tokens: number;
  /** The chars/4 estimate on its own, so estimator drift is measurable. */
  estimated_context_tokens: number;
  context_budget_tokens: number;
  context_fill_ratio: number | null;
  /** Billed prompt over estimate. Above 1 means the gate fires late. */
  estimator_error_ratio: number | null;

  /** Quality proxy: did the plan this turn was working on finish? */
  plan_count: number;
  plan_total_steps: number;
  plan_completed_steps: number;
  plan_completed: boolean | null;

  /**
   * The turn was stopped rather than finished. Interrupted turns are now
   * measured too, and they are the longest ones — so dropping them would bias
   * every aggregate built here downward, while folding them in silently would
   * count an abandoned turn as a completed one. Filter on this instead.
   */
  interrupted: boolean;
}

export interface BashCommandProperties extends BaseEventProperties {
  success: boolean;
  duration_ms: number;
  exit_code?: number;
}

export interface BrowserActionProperties extends BaseEventProperties {
  action_type: "navigate" | "click" | "type" | "snapshot" | "scroll";
  success: boolean;
  duration_ms: number;
}

export interface JobCreatedProperties extends BaseEventProperties {
  job_id: string;
  job_type:
    | "python"
    | "node"
    | "bash"
    | "shell"
    | "agent"
    | "subagent"
    | "swift";
  has_schedule: boolean;
  has_dependencies: boolean;
  schedule_type?: "interval" | "cron" | "at_time";
  /**
   * Owning mini-app. Without this, "agents per app" — the shape of a Paprwork
   * app like My Papr Books — cannot be computed from create events.
   */
  app_id?: string;
  app_count?: number;
  is_standalone?: boolean;
  agent_kind?: JobAgentKind;
  is_agent?: boolean;
}

export interface JobCompletedProperties
  extends BaseEventProperties,
    JobRunTelemetryDimensions {
  exit_code?: number;
  had_retry?: boolean;
  output_size_bytes?: number;
  attempts?: number;
}

export interface JobFailedProperties
  extends BaseEventProperties,
    JobRunTelemetryDimensions {
  error_type: string;
  error_message?: string;
  exit_code?: number;
  attempts?: number;
  retry_class?: string;
  failure_hint?: string;
}

/**
 * How a mini-app came into existence. Without this an automation loop that
 * creates hundreds of apps is indistinguishable from real builder activity —
 * one such loop produced 1,309 "apps created" in a single week.
 */
export type AppCreationSource = "agent" | "user" | "community_install";

/** Local preview inside Paprwork vs the published cloud app. */
export type AppSurface = "local" | "cloud";

export interface AppCreatedProperties extends BaseEventProperties {
  app_id: string;
  has_icon: boolean;
  has_data_sources: boolean;
  creation_source: AppCreationSource;
}

export interface AppOpenedProperties extends BaseEventProperties {
  app_id: string;
  open_source: "tab" | "home_button";
  surface: AppSurface;
}

export interface AppClosedProperties extends BaseEventProperties {
  app_id: string;
  time_open_ms: number;
  surface: AppSurface;
}

export interface AppPublishedProperties extends BaseEventProperties {
  app_id: string;
  /** Published slug, so desktop builds join to cloud visitor events. */
  slug: string;
  visibility: string;
  is_first_publish: boolean;
}

export interface PlanCreatedProperties extends BaseEventProperties {
  plan_id: string;
  step_count: number;
}

export interface PlanStepCompletedProperties extends BaseEventProperties {
  plan_id: string;
  step_index: number;
  total_steps: number;
}

export interface PlanCompletedProperties extends BaseEventProperties {
  plan_id: string;
  time_spent_seconds: number;
  steps_count: number;
}

export interface SettingsOpenedProperties extends BaseEventProperties {
  section: "providers" | "preferences" | "profile" | "api_keys" | "permissions";
}

export interface ProviderConfiguredProperties extends BaseEventProperties {
  provider: "anthropic" | "openai" | "google" | "papr";
  method: "api_key" | "oauth";
}

export interface TelemetryToggledProperties extends BaseEventProperties {
  enabled: boolean;
}

export interface ThemeChangedProperties extends BaseEventProperties {
  from_theme: "light" | "dark" | "system";
  to_theme: "light" | "dark" | "system";
}

export interface DefaultModelChangedProperties extends BaseEventProperties {
  provider: string;
  from_model: string;
  to_model: string;
}

export interface ErrorOccurredProperties extends BaseEventProperties {
  error_type: string;
  error_message: string;
  context?: string;
  stack_trace?: string;
}

export interface ApiErrorProperties extends BaseEventProperties {
  provider: string;
  status_code?: number;
  error_message: string;
  endpoint?: string;
}

export interface SlowOperationProperties extends BaseEventProperties {
  operation_name: string;
  duration_ms: number;
  threshold_ms: number;
}

export interface DatabaseQuerySlowProperties extends BaseEventProperties {
  query_type: string;
  duration_ms: number;
  threshold_ms: number;
}

export interface WebsocketLatencyProperties extends BaseEventProperties {
  latency_ms: number;
  event_type: string;
}

export interface SyncV3MetricProperties extends BaseEventProperties {
  metric_name: string;
  metric_value: number;
  sync_protocol?: "v2" | "v3";
}

// ============================================
// Type Guards
// ============================================

export function isValidEventName(
  name: string,
): name is keyof typeof TelemetryEvents {
  return Object.values(TelemetryEvents).includes(name as any);
}

// ============================================
// Event Property Validation
// ============================================

/**
 * Sanitize event properties to ensure they're safe for Amplitude
 * - Remove undefined values
 * - Truncate long strings
 * - Convert dates to ISO strings
 */
export function sanitizeEventProperties(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(properties)) {
    // Skip undefined values
    if (value === undefined) continue;

    // Convert dates to ISO strings
    if (value instanceof Date) {
      sanitized[key] = value.toISOString();
      continue;
    }

    // Truncate long strings (max 1024 chars for Amplitude)
    if (typeof value === "string" && value.length > 1024) {
      sanitized[key] = value.substring(0, 1021) + "...";
      continue;
    }

    // Pass through primitives and objects
    sanitized[key] = value;
  }

  return sanitized;
}
