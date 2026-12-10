/**
 * Tool Execution Context
 *
 * Provides ambient context to tools (like chatId) without requiring
 * it as an explicit parameter in every tool call.
 *
 * Uses AsyncLocalStorage to ensure context isolation between concurrent agent sessions.
 */

import { AsyncLocalStorage } from "async_hooks";
import type { TurnMetrics } from "../../gateway/services/agent/turnMetrics.js";
import type { GoogleDataRouteContext } from "../../gateway/services/googleDataGuard/index.js";

interface ToolContext {
  chatId: string;
  /** Open mini-app tab from UI focus context (scoped file search). */
  activeAppId?: string;
  /** Set when a sub-agent job is executing tools (delegate_task job id). */
  delegationJobId?: string;
  /** Injected for agent jobs — APP_DB, PAPR_DB_*, JOB_DIR, etc. */
  jobEnv?: Record<string, string>;
  /**
   * Measurement sink for the turn a tool is running inside. Ambient because a
   * tool cannot otherwise know which turn it belongs to. Absent for jobs and
   * sub-agents, where recording is a no-op.
   */
  turnMetrics?: TurnMetrics;
  /** The user's message for this turn (code search reranks with it). */
  userMessage?: string;
  /** Stable id of the assistant row this turn writes; joins searches to the stored message. */
  assistantMessageId?: string;
  /** The model route this turn runs on. Gmail/Drive tools check it (Google Limited Use). */
  googleDataRoute?: GoogleDataRouteContext;
}

interface ToolContextOptions {
  googleDataRoute?: GoogleDataRouteContext;
  userMessage?: string;
  assistantMessageId?: string;
  activeAppId?: string;
  delegationJobId?: string;
  jobEnv?: Record<string, string>;
  turnMetrics?: TurnMetrics;
}

const asyncLocalStorage = new AsyncLocalStorage<ToolContext>();

/**
 * Run a function within a tool context. Use this to wrap agent execution
 * so tools can access chatId via getCurrentChatId().
 */
export function runWithToolContext<T>(
  chatId: string,
  fn: () => T | Promise<T>,
  options?: ToolContextOptions,
): T | Promise<T> {
  return asyncLocalStorage.run(
    {
      chatId,
      activeAppId: options?.activeAppId,
      delegationJobId: options?.delegationJobId,
      jobEnv: options?.jobEnv,
      turnMetrics: options?.turnMetrics,
      userMessage: options?.userMessage,
      assistantMessageId: options?.assistantMessageId,
      googleDataRoute: options?.googleDataRoute,
    },
    fn,
  );
}

/**
 * Set the current chatId for tool execution context.
 * Prefer runWithToolContext() for new code.
 */
export function setToolContext(
  chatId: string,
  options?: ToolContextOptions,
): void {
  asyncLocalStorage.enterWith({
    chatId,
    activeAppId: options?.activeAppId,
    delegationJobId: options?.delegationJobId,
    jobEnv: options?.jobEnv,
    turnMetrics: options?.turnMetrics,
    userMessage: options?.userMessage,
    assistantMessageId: options?.assistantMessageId,
    googleDataRoute: options?.googleDataRoute,
  });
}

/** The user's message for the current turn, when the agent loop set it. */
export function getUserMessageForTools(): string | undefined {
  return asyncLocalStorage.getStore()?.userMessage;
}

/** Stable id of the assistant message the current turn writes, when known. */
export function getAssistantMessageIdForTools(): string | undefined {
  return asyncLocalStorage.getStore()?.assistantMessageId;
}

/** Mastra passes `{ agent: { toolCallId } }` as execute()'s second argument. */
export function toolCallIdFromExecuteContext(ctx: unknown): string | undefined {
  const id = (ctx as { agent?: { toolCallId?: unknown } } | undefined)?.agent?.toolCallId;
  return typeof id === "string" && id ? id : undefined;
}

/** Model route of the current turn, when a model turn is running. */
export function getGoogleDataRouteForTools(): GoogleDataRouteContext | undefined {
  return asyncLocalStorage.getStore()?.googleDataRoute;
}

/** Mini-app id from the open app tab (UI focus), when available. */
export function getActiveAppIdForTools(): string | undefined {
  return asyncLocalStorage.getStore()?.activeAppId;
}

/** Job-scoped env vars (APP_DB, JOB_DIR, …) for agent job bash calls. */
export function getJobToolEnv(): Record<string, string> {
  const context = asyncLocalStorage.getStore();
  return context?.jobEnv ?? {};
}

const JOB_ENV_KEYS = [
  "PAPR_HOME",
  "JOB_DIR",
  "JOB_DB",
  "APP_DB",
  "APP_DB_ALIAS",
  "APP_DB_ID",
  "PAPR_WRITE_DB_IDS",
  "BRIEF_DATE_KEY",
] as const;

/** Collect job-scoped env vars from process.env (cloud sandbox after prepareCloudJobEnvironment). */
export function collectJobEnvFromProcess(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of JOB_ENV_KEYS) {
    const value = env[key];
    if (value) {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("PAPR_DB_") && value) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Get the current chatId from tool execution context
 */
export function getCurrentChatId(): string | null {
  const context = asyncLocalStorage.getStore();
  return context?.chatId ?? null;
}

/**
 * Measurement sink for the turn the calling tool is running inside, when one
 * exists. Null for jobs and sub-agents, where recording is a no-op.
 */
export function getCurrentTurnMetrics(): TurnMetrics | null {
  const context = asyncLocalStorage.getStore();
  return context?.turnMetrics ?? null;
}

/**
 * Sub-agent delegation job id when tools run inside an isolated subagent job session.
 */
export function getCurrentDelegationJobId(): string | null {
  const context = asyncLocalStorage.getStore();
  return context?.delegationJobId ?? null;
}

/**
 * Clear tool execution context (no-op when using runWithToolContext)
 */
export function clearToolContext(): void {
  // Context is scoped to runWithToolContext - no explicit clear needed
}
