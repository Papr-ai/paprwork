import { sanitizeError } from "../../../core/tools/security.js";
import { DiagnosticOperation } from "../../../core/utils/performanceDiagnostics.js";
/**
 * Pi Codex Stream with Tool Loop - Multi-turn tool execution for pi-ai openai-codex
 *
 * When the model returns tool calls (done with reason: toolUse), we:
 * 1. Execute each tool
 * 2. Add assistant message + tool results to context
 * 3. Call streamSimple again
 * 4. Repeat until we get stop/length or hit maxSteps
 *
 * When pi-ai emits toolcall_end then done with reason stop/length (orphan drain),
 * pending tools are executed and the loop continues until the model is truly done.
 * After the stream finishes, AgentService may add a text-only summary if the
 * sequence ends on tool(s). Forced text-only steps (memory / limits) run in-loop.
 */

import type { AssistantMessageEvent } from "@mariozechner/pi-ai";
import { adoptRefreshedToken, isOAuthTokenRejection, type RefreshAuth } from "./oauthRevokedRetry.js";
import {
  applyForcedTextOnlyWrapUpStep,
  applyPlanContinuationStep,
  buildRepetitionRecoveryPlanNudge,
  buildRepetitionRecoveryTextOnlyNudge,
  WRAP_UP_AFTER_TOOLS_NO_TEXT,
} from "../agent/wrapUpContinuation.js";
import {
  sanitizeToolOutput,
} from "../../../core/tools/index.js";
import type { MidTurnTrimOpts } from "../agent/midTurnContextTrim.js";
import {
  recordLoopEnd,
  recordLoopSteps,
  recordObservedContext,
  recordProviderError,
  recordWidthNudge,
  type TurnMetrics,
} from "../agent/turnMetrics.js";
import { updateLiveTurn } from "../agent/liveTurn.js";
import { resolveParallelWidthNudge } from "../agent/parallelWidthNudge.js";
import {
  LENGTH_STOP_RECOVERY_NUDGE,
  shouldRecoverFromLengthStop,
  withLowEffort,
} from "../agent/lengthStopRecovery.js";
import {
  estimateMessagesTokens,
  stripAllAssistantReasoning,
} from "../agent/compactToolResults.js";
import {
  checkPiStreamMemory,
  PI_PROCESS_MEMORY_BACKSTOP_BYTES,
  PI_STREAM_MEMORY_BUDGET_BYTES,
} from "./piStreamMemoryLimits.js";
import {
  applyMidTurnContextShaping,
  resolvePiStreamMemoryLoopAction,
  type PiStreamMemoryLoopAction,
  WRAP_UP_AFTER_MEMORY_BUDGET,
} from "./piStreamMemoryWrapUp.js";
import {
  logPiStreamMemoryCheck,
  logPiTurnEnd,
  logWrapUpTrigger,
  type PiTurnEndReason,
} from "../agent/turnEndDiagnostics.js";
import { toolRepetitionDedupKey } from "../agent/toolRepetitionKey.js";
import { truncateToolResultForModelContext } from "../agent/toolResultTruncation.js";
import {
  extractSeeImage,
  SEE_IMAGE_ATTACHED_NOTE,
  stripInlineImagesFromText,
} from "../agent/stripToolResultImages.js";
import { modelSupportsVision } from "../agent/attachmentVision.js";
import {
  buildTrimGoal,
  scheduleJevTrim,
  type JevTrimRegistry,
} from "../agent/jevToolResultTrim.js";
import {
  EMPTY_PI_AI_BILLING_USAGE,
  accumulatePiAiBillingUsage,
  extractPiAiUsageFromDoneEvent,
  getPiAiContextTokensFromStep,
  type PiAiBillingUsage,
} from "./piAiUsage.js";
import {
  MAX_PROVIDER_RATE_LIMIT_RETRIES,
  type CredentialDescriptor,
  classifyCredentialToken,
  computeRateLimitBackoffMs,
  createProviderQuotaExhaustedError,
  createRateLimitExhaustedError,
  detectProviderQuotaExhaustion,
  isRetryableProviderCapacityError,
  sleepMs,
} from "../../utils/providerRateLimitRetry.js";
/**
 * Truncate tool call ID to 64 characters (OpenAI's maximum length requirement).
 * IDs from various APIs may exceed this limit, causing validation errors.
 */
function yieldRateLimitExhausted(
  error?: unknown,
  credential?: CredentialDescriptor,
): {
  type: "error";
  error: ReturnType<typeof createRateLimitExhaustedError>;
} {
  return {
    type: "error",
    error: createRateLimitExhaustedError(error, credential),
  };
}

/**
 * A refusal that waiting cannot fix, described so the user knows where to go.
 *
 * Returns null when the failure is ordinary capacity pressure, leaving the
 * retry-then-Resume path in charge. Checked before the retry branch at every
 * site that can raise one, so a spent month never spends three attempts
 * discovering it is still spent.
 */
function quotaExhaustedChunk(
  error: unknown,
  credential?: CredentialDescriptor,
): {
  type: "error";
  error: ReturnType<typeof createProviderQuotaExhaustedError>;
} | null {
  const detail = detectProviderQuotaExhaustion(error);
  if (!detail) return null;
  console.warn(
    `[PiCodexToolLoop] Provider quota exhausted (${detail.remedy})` +
      (detail.resetsAt ? `, resets ${detail.resetsAt.toISOString()}` : "") +
      (credential?.kind && credential.kind !== "unknown"
        ? `, credential=${credential.kind}`
        : "") +
      " — not retrying",
  );
  return {
    type: "error",
    error: createProviderQuotaExhaustedError(detail, credential),
  };
}

function truncateToolCallId(id: string): string {
  return id.length > 64 ? id.substring(0, 64) : id;
}

type ToolCallAccum = {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
};

type OurChunk =
  | { type: "text-delta"; text: string }
  | { type: "reasoning-start" }
  | { type: "reasoning-delta"; text: string }
  | { type: "reasoning-end" }
  | {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      args: string | Record<string, unknown>;
    }
  | {
      type: "tool-result";
      toolCallId: string;
      toolName: string;
      result: unknown;
    }
  | {
      type: "finish";
      finishReason: string;
      usage?: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
      };
    }
  | { type: "start-step" }
  | { type: "error"; error: unknown };

/**
 * Coerce arg types that models commonly get wrong:
 * - Numeric strings → numbers ("5" → 5)
 * - Stringified JSON arrays/objects → parsed values
 * Applied before Mastra validation so tools don't silently fail.
 */
function tryParseJsonString(value: string): unknown {
  const trimmed = value.trim();
  if (
    !trimmed.startsWith("[") &&
    !trimmed.startsWith("{") &&
    !trimmed.startsWith('"')
  ) {
    return value;
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function coerceArgTypes(args: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") {
      // "123" or "0" → number (but not "" or "hello")
      if (/^-?\d+(\.\d+)?$/.test(value)) {
        result[key] = Number(value);
        continue;
      }
      // "true"/"false" → boolean
      if (value === "true" || value === "false") {
        result[key] = value === "true";
        continue;
      }
      // Stringified JSON arrays/objects → parsed values
      const parsed = tryParseJsonString(value);
      if (parsed !== value) {
        result[key] = parsed;
        continue;
      }
    }
    result[key] = value;
  }
  return result;
}

/**
 * Execute a single tool call using Mastra tools
 */
export async function executeToolCall(
  toolCall: ToolCallAccum,
  mastraTools: Record<
    string,
    { execute?: (args: unknown, ctx?: { toolCallId: string; messages: unknown[] }) => Promise<unknown> }
  >,
  apiKeys: string[],
  toolContext: {
    chatId: string;
    activeAppId?: string;
    jobEnv?: Record<string, string>;
    delegationJobId?: string;
    turnMetrics?: TurnMetrics;
    assistantMessageId?: string;
    jevTrim?: JevTrimRegistry;
    userMessage?: string;
  },
): Promise<{ toolCallId: string; toolName: string; result: unknown }> {
  const tool = mastraTools[toolCall.toolName];
  if (!tool?.execute) {
    return {
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      result: { error: `Tool not found: ${toolCall.toolName}` },
    };
  }
  try {
    const { runWithToolContext } = await import("../../../core/tools/context.js");
    const rawResult = await runWithToolContext(
      toolContext.chatId,
      // Pass the call id the way the AI SDK loop does (Mastra turns
      // { toolCallId, messages } into ctx.agent), so tools that tag their
      // work by call id (search ids on tool calls) see it on this path too.
      () => tool.execute!(coerceArgTypes(toolCall.args), { toolCallId: toolCall.toolCallId, messages: [] }),
      {
        activeAppId: toolContext.activeAppId,
        jobEnv: toolContext.jobEnv,
        delegationJobId: toolContext.delegationJobId,
        turnMetrics: toolContext.turnMetrics,
        // The tool scope replaces, rather than extends, the outer async context.
        // Retain the same retrieval intent as the SDK path, never a sibling chat's.
        assistantMessageId: toolContext.assistantMessageId,
        userMessage: toolContext.userMessage && sanitizeError(toolContext.userMessage, apiKeys),
      },
    );

    // Validate result exists (catch undefined/null from tool crashes/timeouts)
    if (rawResult === undefined || rawResult === null) {
      console.warn(
        `[PiCodexToolLoop] ⚠️ Tool ${toolCall.toolName} returned ${rawResult === null ? 'null' : 'undefined'} result - possible timeout or crash`,
      );
      return {
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        result: { 
          success: false,
          error: `Tool returned no result (${rawResult === null ? 'null' : 'undefined'} - possible timeout or crash)`,
        },
      };
    }

    // Detect Mastra validation errors (returned as result, not thrown)
    if (
      rawResult &&
      typeof rawResult === "object" &&
      (rawResult as Record<string, unknown>).error === true &&
      typeof (rawResult as Record<string, unknown>).message === "string"
    ) {
      const msg = (rawResult as Record<string, unknown>).message as string;
      console.warn(
        `[PiCodexToolLoop] ⚠️ Mastra validation error for ${toolCall.toolName}: ${msg}`,
      );
      return {
        toolCallId: toolCall.toolCallId,
        toolName: toolCall.toolName,
        result: { error: msg },
      };
    }


    const result = sanitizeToolOutput(rawResult, apiKeys);


    import("../gatewayTelemetry.js").then(({ getGatewayTelemetry }) => {
      void import("../../../core/telemetry/toolCallTelemetry.js").then(({ toolFailureTelemetry }) => {
        const r = result as Record<string, unknown> | null;
        const failed = !!r && typeof r === "object" && ("error" in r || r.success === false);
        // Failures only: successes are counted on paprwork_agent_turn_completed.
        if (!failed) return;
        getGatewayTelemetry().trackFireAndForget("paprwork_tool_called", {
          tool_name: toolCall.toolName,
          success: false,
          ...toolFailureTelemetry(toolCall.toolName, result),
        });
      });
    }).catch(() => {});

    return {
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      result,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);

    import("../gatewayTelemetry.js").then(({ getGatewayTelemetry }) => {
      getGatewayTelemetry().trackFireAndForget("paprwork_tool_called", {
        tool_name: toolCall.toolName,
        success: false,
        error_category: "exception",
      });
    }).catch(() => {});

    return {
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      result: { error: errorMsg },
    };
  }
}

/** Remove tool calls that were cut off before they finished (no toolcall_end, so no result). */
export function dropUnfinishedToolCalls(
  message: { content: unknown[] },
  ran: Array<{ toolCallId: string }>,
): number {
  const ids = new Set(ran.map((t) => t.toolCallId));
  const before = message.content.length;
  message.content = message.content.filter((part) => {
    const p = part as { type?: string; id?: string } | null;
    return !(p && p.type === "toolCall" && !ids.has(truncateToolCallId(String(p.id ?? ""))));
  });
  const dropped = before - message.content.length;
  if (dropped > 0) {
    console.warn(`[PiCodexToolLoop] Dropped ${dropped} tool call(s) cut off mid-write by the output cap`);
  }
  return dropped;
}

/**
 * Add assistant message and tool results to pi-ai context with adaptive truncation
 * Matches the truncation strategy from AI SDK's prepareStep
 */
function appendToolTurnToContext(
  context: { messages: unknown[] },
  assistantMessage: {
    content: unknown[];
    api: string;
    provider: string;
    model: string;
    usage: unknown;
    stopReason: string;
    timestamp: number;
  },
  toolResults: Array<{ toolCallId: string; toolName: string; result: unknown }>,
  _cumulativeTokens: number,
  trim?: {
    registry?: JevTrimRegistry;
    userMessage?: string;
    argsByCallId?: Map<string, unknown>;
  },
): void {
  context.messages.push(assistantMessage);
  const now = Date.now();

  for (const tr of toolResults) {
    let text =
      typeof tr.result === "string"
        ? tr.result
        : safeStringify(tr.result ?? "");

    // Warn if result is empty
    if (text === "" || text === '""' || text === "{}") {
      console.warn(
        `[PiCodexToolLoop] ⚠️ Tool ${tr.toolName} returned empty result.`,
      );
      text = `[Tool ${tr.toolName} returned empty result - possible timeout or crash]`;
    }

    // Screenshots are for the chat card; as base64 text they are unreadable to
    // the model and would eat the cap below. Strip before capping.
    text = stripInlineImagesFromText(text);
    const seeImage = modelSupportsVision(assistantMessage.provider, assistantMessage.model)
      ? extractSeeImage(tr.result)
      : null;
    if (seeImage) text = `${text}\n${SEE_IMAGE_ATTACHED_NOTE}`;

    // Cap pathological results before adding to in-flight context.
    text = truncateToolResultForModelContext(
      text,
      tr.toolCallId,
      tr.toolName,
    );

    const resultObj = tr.result && typeof tr.result === "object" ? tr.result as Record<string, unknown> : null;
    const isError = resultObj
      ? resultObj.success === false || typeof resultObj.error === "string"
      : false;

    if (trim?.registry) {
      const args = trim.argsByCallId?.get(tr.toolCallId) as { command?: unknown } | undefined;
      scheduleJevTrim(
        trim.registry,
        tr.toolCallId,
        tr.toolName,
        text,
        buildTrimGoal(trim.userMessage ?? "", typeof args?.command === "string" ? args.command : ""),
      );
    }

    // Cap pathological results; full data remains in SQLite for get_full_tool_result.
    context.messages.push({
      role: "toolResult",
      toolCallId: tr.toolCallId,
      toolName: tr.toolName,
      content: seeImage
        ? [
            { type: "text" as const, text },
            { type: "image" as const, data: seeImage.data, mimeType: seeImage.mimeType },
          ]
        : [{ type: "text" as const, text }],
      isError,
      timestamp: now,
    });
  }
}


/**
 * Create a stream that runs multiple pi-ai turns when the model returns tool calls
 */
/**
 * Safe JSON serialization that handles circular references and errors
 */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_, val) => {
      // Handle circular references
      if (val && typeof val === 'object') {
        if (val[Symbol.for('__visited')]) {
          return '[Circular]';
        }
        val[Symbol.for('__visited')] = true;
      }
      return val;
    }, 2);
  } catch (err) {
    return `[Serialization failed: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

export async function* createPiCodexStreamWithToolLoop(
  streamSimple: (
    model: unknown,
    context: unknown,
    options: unknown,
  ) => AsyncIterable<AssistantMessageEvent>,
  piModel: unknown,
  initialContext: {
    systemPrompt?: string;
    messages: unknown[];
    tools?: unknown[];
  },
  streamOptions: {
    apiKey: string;
    sessionId: string;
    signal?: AbortSignal;
    reasoning?: string;
    cacheRetention?: "none" | "short" | "long";
    headers?: Record<string, string>;
    onPayload?: (
      params: Record<string, unknown>,
      model: unknown,
    ) =>
      | Record<string, unknown>
      | undefined
      | Promise<Record<string, unknown> | undefined>;
  },
  mastraTools: Record<
    string,
    { execute?: (args: unknown) => Promise<unknown> }
  >,
  apiKeys: string[],
  maxSteps: number,
  /** Bounds plus `maxTokens` — the model-aware budget this turn must stay inside. */
  historyTrimBounds?: MidTurnTrimOpts,
  toolContext?: {
    chatId: string;
    activeAppId?: string;
    jobEnv?: Record<string, string>;
    delegationJobId?: string;
    turnMetrics?: TurnMetrics;
    assistantMessageId?: string;
    /** JEV_TOOL_TRIM experiment registry for this turn (see jevToolResultTrim.ts). */
    jevTrim?: JevTrimRegistry;
    /** The user's message, for the Jev trim goal. */
    userMessage?: string;
    /**
     * false = sub-agent opted out of stale tool-result compaction and oldest-turn
     * trimming. Memory-pressure compaction still runs (process safety).
     */
    contextTrimming?: boolean;
    /**
     * True once the user sent a follow-up and asked this turn to pause at the
     * next tool boundary (see agent/steerYield.ts).
     */
    shouldYield?: () => boolean;
  },
  /**
   * Consulted when the model stops on its own. Returning a nudge keeps the loop
   * running with tools intact, which is how a turn that stopped mid-plan gets
   * resumed. Owned by AgentService so this layer stays free of PlanService.
   */
  resolveModelStop?: (info: {
    trailingText: string;
    step: number;
    totalToolCalls: number;
    continuationsUsed: number;
  }) => Promise<{ nudge: string; pendingSteps: number } | null>,
  /**
   * Which credential this turn goes out with, so a refusal can name it. Only
   * the provider is worth passing — the kind is read off the token below.
   */
  credential?: {
    provider?: string;
    /** Returns the current token when it differs from the one in use. */
    refreshAuth?: RefreshAuth;
  },
): AsyncGenerator<OurChunk> {
  const context = {
    ...initialContext,
    messages: [...initialContext.messages],
  };

  // Read from the token rather than from the caller's auth-mode setting: a
  // refusal has to say what was *sent*, since that is the only thing that can
  // tell a user whether flipping the Settings toggle reached the request.
  const activeCredential: CredentialDescriptor = {
    provider: credential?.provider,
    kind: classifyCredentialToken(streamOptions.apiKey),
  };

  let step = 0;
  let totalToolCalls = 0; // Track total tool calls across all steps
  let cumulativeTokens = 0; // Track token usage for adaptive truncation
  let accumulatedBilling: PiAiBillingUsage = { ...EMPTY_PI_AI_BILLING_USAGE };
  
  // CIRCUIT BREAKER 1: Validation error tracking (Issue 65)
  let validationErrorCount = 0;
  const MAX_VALIDATION_ERRORS = 20; // Abort after 20 validation errors
  
  // Per-stream memory budget (baseline captured before context/tool accumulation)
  const baselineHeap = process.memoryUsage().heapUsed;

  /** One forced text-only step (memory budget or hard tool/step limits). */
  let textOnlyWrapUpStepUsed = false;

  /** One recovery step after identical tool+args loop detection. */
  let repetitionRecoveryUsed = false;

  // Detect repetitive tool calls (possible infinite loop)
  const recentToolCalls: Array<{ name: string; args: string }> = [];
  const MAX_RECENT_TOOL_CALLS = 10;
  const REPETITION_THRESHOLD = 5; // Same tool+args 5+ times in recent window → warn
  const REPETITION_ABORT_THRESHOLD = 8; // Hard abort on identical tool+args loops only

  // Fast char-based estimate — avoid JSON.stringify on 100K+ token contexts.
  // Messages only: the system prompt and the tool schemas are separate fields
  // on the pi-ai context, so the first request is far larger than this reads.
  // Kept for the turn metric's estimate; the provider's own figure replaces
  // `cumulativeTokens` as soon as a step reports usage.
  cumulativeTokens = estimateMessagesTokens(context.messages);
  const initialEstimatedTokens = cumulativeTokens;

  console.log(
    `[PiCodexToolLoop] Starting with ~${Math.round(cumulativeTokens / 1000)}K tokens ` +
      `(chatId=${toolContext?.chatId ?? "unknown"}, sessionId=${streamOptions.sessionId})`,
  );

  let turnEndLogged = false;
  let lastModelFinishReason: string | null = null;
  let lastResponseId: string | null = null;
  let streamedTextChars = 0;

  /** Text streamed during the current step — i.e. after the previous step's tools. */
  let stepText = "";
  let planContinuationsUsed = 0;
  /** Steps resumed after hitting the output cap mid-thought (lengthStopRecovery.ts). */
  let lengthRecoveriesUsed = 0;
  /** Set by a length-stop recovery; read and cleared at the top of the next step. */
  let lowEffortStep = false;
  /** Bounded by MAX_WIDTH_NUDGES_PER_TURN — see parallelWidthNudge.ts. */
  let widthNudgesIssued = 0;

  const emitTurnEnd = (
    reason: PiTurnEndReason,
    extra?: {
      memoryCheck?: ReturnType<typeof checkPiStreamMemory>;
      memoryAction?: PiStreamMemoryLoopAction["kind"];
    },
  ): void => {
    if (turnEndLogged) {
      return;
    }
    turnEndLogged = true;
    // The loop counts its own steps, and this runs exactly once per turn.
    // `initialEstimatedTokens` rather than `cumulativeTokens`, which by now
    // holds a provider-reported figure and belongs on the observed peak.
    recordLoopSteps(toolContext?.turnMetrics, {
      steps: step,
      estimatedTokens: initialEstimatedTokens,
      historyTokenBudget: historyTrimBounds?.maxTokens,
    });
    recordLoopEnd(toolContext?.turnMetrics, {
      reason,
      modelFinishReason: lastModelFinishReason,
      responseId: lastResponseId,
    });
    logPiTurnEnd({
      chatId: toolContext?.chatId,
      sessionId: streamOptions.sessionId,
      reason,
      step,
      maxSteps,
      totalToolCalls,
      cumulativeTokens,
      modelFinishReason: lastModelFinishReason,
      textOnlyWrapUpUsed: textOnlyWrapUpStepUsed,
      validationErrorCount,
      memoryCheck: extra?.memoryCheck,
      memoryAction: extra?.memoryAction,
      assistantTextPreview:
        streamedTextChars > 0 ? `~${streamedTextChars} chars streamed to UI` : undefined,
    });
  };

  // `<=` leaves room for one text-only step after the budget is spent (below).
  stepLoop: while (step <= maxSteps) {
    // Only the step right after a length-stop recovery runs at low effort.
    const stepLowEffort = lowEffortStep;
    lowEffortStep = false;
    if (streamOptions.signal?.aborted) {
      emitTurnEnd("aborted");
      break stepLoop;
    }

    // The step budget ran out on a tool step. The fixed force-stop threshold
    // (95) never fires for a small budget — an agent job with maxTurns 4 — so
    // without this the turn ends on its last tool result with no reply, and
    // the job fails with "produced no output" (#675). Spend one extra step,
    // tools removed, so the model writes its answer from what it already has.
    if (step >= maxSteps) {
      if (textOnlyWrapUpStepUsed) {
        break stepLoop;
      }
      console.warn(
        `[PiCodexToolLoop] Step budget (${maxSteps}) spent on tool calls. Text-only wrap-up.`,
      );
      textOnlyWrapUpStepUsed = true;
      applyForcedTextOnlyWrapUpStep(context, WRAP_UP_AFTER_TOOLS_NO_TEXT);
      logWrapUpTrigger({
        chatId: toolContext?.chatId,
        sessionId: streamOptions.sessionId,
        trigger: "step_budget_spent",
        step,
        totalToolCalls,
      });
    }

    // CIRCUIT BREAKER 1: Check validation error count (Issue 65)
    if (validationErrorCount >= MAX_VALIDATION_ERRORS) {
      console.error(
        `[PiCodexToolLoop] 🚨 CRITICAL: ${validationErrorCount} validation errors detected. ` +
        `Aborting to prevent infinite validation loop.`
      );
      yield {
        type: "error",
        error: {
          type: "validation_loop",
          message: `Too many validation errors (${validationErrorCount}). This usually indicates a schema mismatch or malformed data. Please refresh and try again.`,
        },
      };
      emitTurnEnd("validation_loop");
      break;
    }
    
    // CIRCUIT BREAKER 2: Per-stream + process backstop memory checks
    const memoryCheck = checkPiStreamMemory(baselineHeap);
    const memoryAction = resolvePiStreamMemoryLoopAction(
      memoryCheck,
      textOnlyWrapUpStepUsed,
    );

    logPiStreamMemoryCheck({
      chatId: toolContext?.chatId,
      step,
      check: memoryCheck,
      action: memoryAction,
    });

    if (memoryAction.kind === "process_error") {
      const streamMb = Math.round(memoryCheck.streamDelta / 1024 / 1024);
      const heapMb = Math.round(memoryCheck.heapUsed / 1024 / 1024);
      const budgetMb = Math.round(PI_STREAM_MEMORY_BUDGET_BYTES / 1024 / 1024);
      const backstopMb = Math.round(PI_PROCESS_MEMORY_BACKSTOP_BYTES / 1024 / 1024);
      console.error(
        `[PiCodexToolLoop] 🚨 CRITICAL: Process memory backstop exceeded — ` +
          `stream +${streamMb}MB (limit ${budgetMb}MB), process heap ${heapMb}MB ` +
          `(backstop ${backstopMb}MB). Aborting this stream.`,
      );
      yield {
        type: "error",
        error: {
          type: "process_memory_exhaustion",
          message:
            "The agent service is under heavy load (too many parallel tasks). " +
            "Try again shortly, restart the app, or stagger scheduled agent jobs.",
        },
      };
      emitTurnEnd("process_memory_error", {
        memoryCheck,
        memoryAction: memoryAction.kind,
      });
      break;
    }

    if (memoryAction.kind === "graceful_end") {
      console.warn(
        `[PiCodexToolLoop] Stream memory still high after wrap-up step ` +
          `(+${Math.round(memoryCheck.streamDelta / 1024 / 1024)}MB) — ending turn gracefully`,
      );
      emitTurnEnd("memory_graceful_end", {
        memoryCheck,
        memoryAction: memoryAction.kind,
      });
      break stepLoop;
    }

    let memoryPressure = false;
    if (memoryAction.kind === "force_wrap_up") {
      textOnlyWrapUpStepUsed = true;
      applyForcedTextOnlyWrapUpStep(context, WRAP_UP_AFTER_MEMORY_BUDGET);
      memoryPressure = true;
      logWrapUpTrigger({
        chatId: toolContext?.chatId,
        sessionId: streamOptions.sessionId,
        trigger: "memory_force_wrap_up",
        step,
        totalToolCalls,
        memoryCheck,
      });
      console.warn(
        `[PiCodexToolLoop] Stream memory budget exceeded ` +
          `(+${Math.round(memoryCheck.streamDelta / 1024 / 1024)}MB) — ` +
          `compacting context and forcing wrap-up summary (tools disabled)`,
      );
    } else {
      memoryPressure = memoryAction.memoryPressure;
      if (memoryPressure) {
        console.warn(
          `[PiCodexToolLoop] ⚠️ High stream memory: +${Math.round(memoryCheck.streamDelta / 1024 / 1024)}MB ` +
            `(process heap ${Math.round(memoryCheck.heapUsed / 1024 / 1024)}MB) — applying aggressive compaction`,
        );
      }
    }

    if (step > 0) {
      yield { type: "start-step" };
    }

    const trimmingOn = toolContext?.contextTrimming !== false;
    applyMidTurnContextShaping(
      context.messages,
      trimmingOn ? historyTrimBounds : undefined,
      memoryPressure,
      {
        skipStaleToolCompaction: step === 0 || !trimmingOn,
        jevTrim: toolContext?.jevTrim,
        turnMetrics: toolContext?.turnMetrics,
      },
    );

    const toolCallsThisTurn: ToolCallAccum[] = [];
    let lastFinishReason: string | null = null;
    let finalMessage: {
      content: unknown[];
      api: string;
      provider: string;
      model: string;
      usage: unknown;
      stopReason: string;
      timestamp: number;
    } | null = null;

    let stepStreamCompleted = false;
    let rateLimitAttempt = 0;
    let authRetried = false;

    while (!stepStreamCompleted) {
      toolCallsThisTurn.length = 0;
      lastFinishReason = null;
      finalMessage = null;
      stepText = "";

      let capacityError: unknown | null = null;
      let shouldRetryCapacity = false;
      let shouldRetryAuth = false;

      const requestTrace = new DiagnosticOperation("model", "provider-request", {
        chatId: toolContext?.chatId, provider: credential?.provider,
      });
      let requestCompleted = false;
      let requestFailed = false;
      try {
        let piStream: AsyncIterable<AssistantMessageEvent>;
        try {
          piStream = streamSimple(
            piModel,
            context,
            stepLowEffort ? withLowEffort(streamOptions) : streamOptions,
          );
        } catch (err) {
          requestFailed = true; requestTrace.error(err);
          recordProviderError(toolContext?.turnMetrics, err);
          const quotaChunk = quotaExhaustedChunk(err, activeCredential);
          if (quotaChunk) {
            yield quotaChunk;
            emitTurnEnd("rate_limit_exhausted");
            return;
          }
          if (isRetryableProviderCapacityError(err)) {
            if (rateLimitAttempt < MAX_PROVIDER_RATE_LIMIT_RETRIES) {
              capacityError = err;
              shouldRetryCapacity = true;
            } else {
              yield yieldRateLimitExhausted(err, activeCredential);
              emitTurnEnd("rate_limit_exhausted");
              return;
            }
          } else if (err && typeof err === "object" && "errors" in err) {
            validationErrorCount++;
            console.error(
              `[PiCodexToolLoop] ❌ Validation error #${validationErrorCount}: ${safeStringify(err)}`,
            );

            if (validationErrorCount >= MAX_VALIDATION_ERRORS) {
              console.error(
                `[PiCodexToolLoop] 🚨 CRITICAL: Reached ${MAX_VALIDATION_ERRORS} validation errors. Aborting.`,
              );
              yield {
                type: "error",
                error: {
                  type: "validation_loop",
                  message:
                    "Too many validation errors. This usually indicates a schema mismatch. Please refresh and try again.",
                },
              };
              emitTurnEnd("validation_loop");
              return;
            }

            stepStreamCompleted = true;
            continue stepLoop;
          } else {
            throw err;
          }
        }

        if (!shouldRetryCapacity) {
          for await (const event of piStream!) {
            if (event.type === "done") requestCompleted = true;
            if (["text_delta", "thinking_delta", "toolcall_delta"].includes(event.type)) requestTrace.event(event.type === "text_delta");
            if (event.type === "error") {
              requestFailed = true;
              requestTrace.error(event.error);
              recordProviderError(toolContext?.turnMetrics, event.error);
            }
            if (event.type === "error") {
              const apiError =
                (event as { error?: unknown }).error ?? event;
              if (!authRetried && isOAuthTokenRejection(apiError)) {
                authRetried = true;
                if (await adoptRefreshedToken(streamOptions, credential?.refreshAuth)) {
                  console.warn("[PiCodexToolLoop] Token was replaced mid-turn — retrying step with the current one");
                  shouldRetryAuth = true;
                  break;
                }
              }
              const quotaChunk = quotaExhaustedChunk(apiError, activeCredential);
              if (quotaChunk) {
                yield quotaChunk;
                emitTurnEnd("rate_limit_exhausted");
                return;
              }
              if (isRetryableProviderCapacityError(apiError)) {
                if (rateLimitAttempt < MAX_PROVIDER_RATE_LIMIT_RETRIES) {
                  capacityError = apiError;
                  shouldRetryCapacity = true;
                  break;
                }
                yield yieldRateLimitExhausted(apiError, activeCredential);
                emitTurnEnd("rate_limit_exhausted");
                return;
              }
            }

            if (event.type === "toolcall_end" && event.toolCall) {
              toolCallsThisTurn.push({
                toolCallId: truncateToolCallId(event.toolCall.id),
                toolName: event.toolCall.name,
                args: event.toolCall.arguments ?? {},
              });
            }
            if (event.type === "done") {
              lastFinishReason =
                event.reason === "toolUse"
                  ? "tool-calls"
                  : event.reason === "length"
                    ? "length"
                    : "stop";
              lastModelFinishReason = lastFinishReason;
              finalMessage = event.message;
              lastResponseId =
                (event.message as { responseId?: string } | undefined)?.responseId ??
                lastResponseId;

              const stepUsage = extractPiAiUsageFromDoneEvent(event);
              if (step === 1 && event.message?.usage) {
                console.log(
                  `[PiCodexToolLoop] Step 1 raw usage from API:`,
                  JSON.stringify(event.message.usage),
                );
              }
              if (stepUsage) {
                cumulativeTokens = getPiAiContextTokensFromStep(stepUsage);
                recordObservedContext(
                  toolContext?.turnMetrics,
                  cumulativeTokens,
                );
                // The AI SDK route publishes from onStepFinish; this loop is
                // the OAuth equivalent. Without it the live meter sat at
                // 0 steps / 0% for every subscription turn.
                if (toolContext?.chatId) {
                  updateLiveTurn(toolContext.chatId, {
                    steps: step + 1, // `step` advances only after this step's tools run
                    toolCalls: totalToolCalls,
                    peakContextTokens: cumulativeTokens,
                  });
                }
                accumulatedBilling = accumulatePiAiBillingUsage(
                  accumulatedBilling,
                  stepUsage,
                );
                console.log(
                  `[PiCodexToolLoop] Step ${step}: ~${Math.round(cumulativeTokens / 1000)}K context tokens` +
                    ` (${stepUsage.promptTokens} input + ${stepUsage.completionTokens} output` +
                    (stepUsage.cacheReadTokens || stepUsage.cacheWriteTokens
                      ? `, cache read ${stepUsage.cacheReadTokens} / write ${stepUsage.cacheWriteTokens}`
                      : "") +
                    `)`,
                );
                if (
                  stepUsage.cacheReadTokens > 0 ||
                  stepUsage.cacheWriteTokens > 0
                ) {
                  console.log(
                    `[PiCodexToolLoop] 💾 Anthropic cache — read: ${stepUsage.cacheReadTokens}, write: ${stepUsage.cacheWriteTokens} tokens`,
                  );
                }
              }

              if (event.reason === "toolUse") continue;

              // Anthropic can hit maxTokens mid-turn after streaming complete tool_use
              // blocks. Do not yield finish here — orchestrator would terminate and
              // orphan them. shouldDrainOrphanedTools executes pending calls below.
              if (event.reason === "length" && toolCallsThisTurn.length > 0) {
                console.warn(
                  `[PiCodexToolLoop] ⚠️ Model hit maxTokens mid-turn with ${toolCallsThisTurn.length} pending tool call(s). ` +
                    `Skipping finish yield; draining pending tools instead.`,
                );
                continue;
              }

              const finishChunk = adaptPiStreamToAISDKEvent(
                event,
                accumulatedBilling,
              );
              if (
                finishChunk &&
                finishChunk.type === "finish" &&
                finishChunk.usage
              ) {
                (finishChunk.usage as Record<string, unknown>).contextTokens =
                  cumulativeTokens;
              }
              if (finishChunk) yield finishChunk;
              continue;
            }

            const chunk = adaptPiStreamToAISDKEvent(event);
            if (chunk?.type === "error") {
              const quotaChunk = quotaExhaustedChunk(chunk.error, activeCredential);
              if (quotaChunk) {
                yield quotaChunk;
                emitTurnEnd("rate_limit_exhausted");
                return;
              }
              if (isRetryableProviderCapacityError(chunk.error)) {
                if (rateLimitAttempt < MAX_PROVIDER_RATE_LIMIT_RETRIES) {
                  capacityError = chunk.error;
                  shouldRetryCapacity = true;
                  break;
                }
                yield yieldRateLimitExhausted(chunk.error, activeCredential);
                emitTurnEnd("rate_limit_exhausted");
                return;
              }
            }
            // Defer tool-call UI until we execute — emitting early orphans the
            // turn when capacity retries or wrap-up ends before execution.
            if (chunk?.type === "tool-call") {
              continue;
            }
            if (chunk?.type === "text-delta") {
              const delta = (chunk as { text?: string }).text;
              if (typeof delta === "string") {
                streamedTextChars += delta.length;
                stepText += delta;
              }
            }
            if (chunk) yield chunk;
          }
        }
      } catch (err) {
        requestFailed = true; requestTrace.error(err);
        recordProviderError(toolContext?.turnMetrics, err);
        if (
          !authRetried &&
          isOAuthTokenRejection(err) &&
          ((authRetried = true), await adoptRefreshedToken(streamOptions, credential?.refreshAuth))
        ) {
          shouldRetryAuth = true;
        } else {
        const quotaChunk = quotaExhaustedChunk(err, activeCredential);
        if (quotaChunk) {
          yield quotaChunk;
          emitTurnEnd("rate_limit_exhausted");
          return;
        }
        if (isRetryableProviderCapacityError(err)) {
          if (rateLimitAttempt < MAX_PROVIDER_RATE_LIMIT_RETRIES) {
            capacityError = err;
            shouldRetryCapacity = true;
          } else {
            yield yieldRateLimitExhausted(err, activeCredential);
            emitTurnEnd("rate_limit_exhausted");
            return;
          }
        } else {
          throw err;
        }
        }
      } finally {
        requestTrace.finish(requestFailed ? "error" : requestCompleted ? "completed" : "cancelled");
      }

      if (shouldRetryAuth) continue;

      if (shouldRetryCapacity && capacityError) {
        const waitMs = computeRateLimitBackoffMs(
          rateLimitAttempt,
          capacityError,
        );
        console.warn(
          `[PiCodexToolLoop] Provider capacity limit (attempt ${rateLimitAttempt + 1}/${MAX_PROVIDER_RATE_LIMIT_RETRIES + 1}). Waiting ${waitMs}ms silently…`,
        );
        await sleepMs(waitMs);
        rateLimitAttempt += 1;
        continue;
      }

      stepStreamCompleted = true;
    }

    const isToolUseStep =
      lastFinishReason === "tool-calls" &&
      toolCallsThisTurn.length > 0 &&
      finalMessage != null;
    // pi-ai can emit toolcall_end (UI shows the call) then done with reason stop/length
    // instead of toolUse — previously we skipped execution and streamOrchestrator
    // marked them orphaned. Drain pending calls before ending the turn.
    const shouldDrainOrphanedTools =
      toolCallsThisTurn.length > 0 &&
      finalMessage != null &&
      (lastFinishReason === "stop" || lastFinishReason === "length");

    if (
      (isToolUseStep || shouldDrainOrphanedTools) &&
      finalMessage != null &&
      !streamOptions.signal?.aborted
    ) {
      if (textOnlyWrapUpStepUsed) {
        // Forced text-only step — pending calls were never emitted to the UI.
        console.warn(
          `[PiCodexToolLoop] Text-only wrap-up: ignoring ${toolCallsThisTurn.length} tool call(s)`,
        );
        emitTurnEnd("text_only_wrap_up_ignored_tools");
        break stepLoop;
      }

      const doneMessage = finalMessage;
      if (shouldDrainOrphanedTools) {
        console.warn(
          `[PiCodexToolLoop] ⚠️ Draining ${toolCallsThisTurn.length} pending tool call(s) ` +
            `after finish reason "${lastFinishReason}" (expected toolUse). ` +
            `Executing to prevent orphaned tool results.`,
        );
      }

      // Update total tool call counter
      totalToolCalls += toolCallsThisTurn.length;
      if (toolContext?.chatId) {
        updateLiveTurn(toolContext.chatId, {
          steps: step + 1, // `step` advances only after this step's tools run
          toolCalls: totalToolCalls,
        });
      }
      
      // Track recent tool calls to detect loops
      for (const tc of toolCallsThisTurn) {
        const argsStr = JSON.stringify(tc.args);
        recentToolCalls.push({ name: tc.toolName, args: argsStr });
      }
      if (recentToolCalls.length > MAX_RECENT_TOOL_CALLS) {
        recentToolCalls.splice(0, recentToolCalls.length - MAX_RECENT_TOOL_CALLS);
      }
      
      // Check for repetitive tool calls (identical tool + full args)
      const toolCallCounts = new Map<string, number>();
      for (const tc of recentToolCalls) {
        const key = toolRepetitionDedupKey(tc.name, tc.args);
        toolCallCounts.set(key, (toolCallCounts.get(key) || 0) + 1);
      }
      
      const maxRepetitions = Math.max(...Array.from(toolCallCounts.values()));
      if (maxRepetitions >= REPETITION_THRESHOLD) {
        const repetitiveCall = Array.from(toolCallCounts.entries()).find(
          ([_, count]) => count === maxRepetitions
        );
        console.warn(
          `[PiCodexToolLoop] ⚠️ LOOP DETECTED: Tool call repeated ${maxRepetitions} times in last ${MAX_RECENT_TOOL_CALLS} calls. ` +
          `Call: ${repetitiveCall?.[0].substring(0, 80)}...`
        );
      }

      // Hard stop only on identical tool+args loops (not same tool with different args).
      // Agent jobs legitimately call bash many times with different commands.
      if (maxRepetitions >= REPETITION_ABORT_THRESHOLD) {
        const repetitiveCall = Array.from(toolCallCounts.entries()).find(
          ([, count]) => count === maxRepetitions,
        );
        const toolName = repetitiveCall?.[0].split(":")[0] ?? "tool";

        if (!repetitionRecoveryUsed) {
          repetitionRecoveryUsed = true;
          recentToolCalls.length = 0;

          console.warn(
            `[PiCodexToolLoop] 🔄 Repetition recovery: identical ${toolName} call ${maxRepetitions}× in last ${MAX_RECENT_TOOL_CALLS} — nudging model instead of ending turn.`,
          );

          const skippedResults = toolCallsThisTurn.map((tc) => ({
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            result:
              `Skipped — identical ${toolName} call repeated ${maxRepetitions} times. ` +
              `Do not retry this exact call; use a different approach.`,
          }));
          appendToolTurnToContext(
            context,
            doneMessage,
            skippedResults,
            cumulativeTokens,
          );
          stripAllAssistantReasoning(context.messages as unknown[]);

          let usedPlanContinuation = false;
          if (resolveModelStop) {
            try {
              const continuation = await resolveModelStop({
                trailingText: stepText,
                step,
                totalToolCalls,
                continuationsUsed: planContinuationsUsed,
              });
              if (continuation) {
                planContinuationsUsed += 1;
                usedPlanContinuation = true;
                applyPlanContinuationStep(
                  context,
                  buildRepetitionRecoveryPlanNudge(
                    toolName,
                    maxRepetitions,
                    continuation.nudge,
                  ),
                );
                console.warn(
                  `[TurnEnd:repetition-recovery] ${JSON.stringify({
                    ts: new Date().toISOString(),
                    chatId: toolContext?.chatId ?? null,
                    sessionId: streamOptions.sessionId,
                    toolName,
                    repetitions: maxRepetitions,
                    pendingSteps: continuation.pendingSteps,
                    continuation: planContinuationsUsed,
                  })}`,
                );
              }
            } catch (err) {
              console.warn(
                `[PiCodexToolLoop] Repetition recovery plan check failed:`,
                err instanceof Error ? err.message : err,
              );
            }
          }

          if (!usedPlanContinuation) {
            applyForcedTextOnlyWrapUpStep(
              context,
              buildRepetitionRecoveryTextOnlyNudge(toolName, maxRepetitions),
            );
            textOnlyWrapUpStepUsed = true;
          }

          step++;
          stepText = "";
          continue stepLoop;
        }

        console.error(
          `[PiCodexToolLoop] 🛑 HARD STOP: Identical ${toolName} call repeated ${maxRepetitions} times after recovery — forcing text-only wrap-up.`,
        );
        applyForcedTextOnlyWrapUpStep(
          context,
          buildRepetitionRecoveryTextOnlyNudge(toolName, maxRepetitions),
        );
        textOnlyWrapUpStepUsed = true;
        emitTurnEnd("repetition_abort");
        step++;
        continue stepLoop;
      }
      
      console.log(
        `[PiCodexToolLoop] Step ${step}: ${toolCallsThisTurn.length} tools this turn, ${totalToolCalls} total tool calls`
      );
      
      // Check tool result count in context for pressure warnings
      const toolResultCount = context.messages.filter(
        (m: any) => m.role === 'toolResult'
      ).length;
      
      if (toolResultCount > 100) {
        console.warn(
          `[PiCodexToolLoop] ⚠️ High tool result count: ${toolResultCount} results in context (${Math.round(cumulativeTokens / 1000)}K tokens). ` +
          `Performance may degrade.`
        );
      }
      
      if (toolResultCount > 200) {
        console.error(
          `[PiCodexToolLoop] 🚨 CRITICAL: ${toolResultCount} tool results in context (${Math.round(cumulativeTokens / 1000)}K tokens)! ` +
          `Recommend summarization or context reset.`
        );
      }
      
      // HARD LIMIT: Check total tool calls (not just steps)
      // Even if agent makes multiple tool calls per step, we enforce a hard limit
      const MAX_TOTAL_TOOL_CALLS = maxSteps * 2; // Allow 2x maxSteps as absolute maximum
      if (totalToolCalls >= MAX_TOTAL_TOOL_CALLS) {
        console.error(
          `[PiCodexToolLoop] 🛑 HARD LIMIT: ${totalToolCalls} tool calls exceeds maximum (${MAX_TOTAL_TOOL_CALLS}). ` +
          `Forcing text-only wrap-up.`,
        );
        textOnlyWrapUpStepUsed = true;
        applyForcedTextOnlyWrapUpStep(context, WRAP_UP_AFTER_TOOLS_NO_TEXT);
        logWrapUpTrigger({
          chatId: toolContext?.chatId,
          sessionId: streamOptions.sessionId,
          trigger: "tool_call_hard_limit",
          step,
          totalToolCalls,
        });
        continue stepLoop;
      }
      
      // Execute all tools in parallel — full results preserved for this turn.
      // Stale results from prior turns are compacted before the next model call.
      if (streamOptions.signal?.aborted) {
        emitTurnEnd("aborted");
        break stepLoop;
      }

      for (const tc of toolCallsThisTurn) {
        yield {
          type: "tool-call",
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          args: tc.args,
        };
      }

      const toolResults = await Promise.all(
        toolCallsThisTurn.map((tc) =>
          executeToolCall(
            tc,
            mastraTools,
            apiKeys,
            toolContext ?? { chatId: streamOptions.sessionId },
          ),
        ),
      );

      for (const tr of toolResults) {
        if (
          tr.result &&
          typeof tr.result === "object" &&
          typeof (tr.result as Record<string, unknown>).error === "string" &&
          String((tr.result as Record<string, unknown>).error).includes(
            "Tool input validation failed",
          )
        ) {
          validationErrorCount++;
        }
        yield {
          type: "tool-result",
          toolCallId: tr.toolCallId,
          toolName: tr.toolName,
          result: tr.result,
        };
      }

      if (validationErrorCount >= MAX_VALIDATION_ERRORS) {
        console.error(
          `[PiCodexToolLoop] 🚨 CRITICAL: ${validationErrorCount} validation errors detected. Aborting.`,
        );
        yield {
          type: "error",
          error: {
            type: "validation_loop",
            message: `Too many validation errors (${validationErrorCount}). This usually indicates a schema mismatch or malformed tool arguments. Please refresh and try again.`,
          },
        };
        emitTurnEnd("validation_loop");
        break stepLoop;
      }

      // Check if approaching step limit
      const STEP_WARNING_THRESHOLD = 90;
      const STEP_FORCE_STOP_THRESHOLD = 95;
      
      if (step >= STEP_FORCE_STOP_THRESHOLD) {
        console.warn(
          `[PiCodexToolLoop] 🛑 Reached ${step} steps (force stop threshold). Text-only wrap-up.`,
        );
        textOnlyWrapUpStepUsed = true;
        applyForcedTextOnlyWrapUpStep(context, WRAP_UP_AFTER_TOOLS_NO_TEXT);
        logWrapUpTrigger({
          chatId: toolContext?.chatId,
          sessionId: streamOptions.sessionId,
          trigger: "step_limit",
          step,
          totalToolCalls,
        });
        continue stepLoop;
      } else if (step >= STEP_WARNING_THRESHOLD) {
        // At 90+ steps, warn the model
        console.warn(
          `[PiCodexToolLoop] ⚠️ Step ${step}/${maxSteps}: Approaching step limit. ` +
          `Model should wrap up soon.`
        );
        
        // Inject warning into the last tool result
        if (toolResults.length > 0) {
          const lastResult = toolResults[toolResults.length - 1];
          const warning = `\n\n[⚠️ Note: You've made ${step} tool calls out of ${maxSteps} maximum. Please wrap up and provide your response soon.]`;
          
          if (typeof lastResult.result === 'string') {
            lastResult.result += warning;
          } else if (lastResult.result && typeof lastResult.result === 'object') {
            (lastResult.result as any)._stepWarning = `Step ${step}/${maxSteps} - please wrap up`;
          }
        }
      }

      if (isToolUseStep) {
        // Append full tool results for the current turn (never truncated mid-turn).
        appendToolTurnToContext(context, doneMessage, toolResults, cumulativeTokens, {
          registry: toolContext?.jevTrim,
          userMessage: toolContext?.userMessage,
          argsByCallId: new Map(toolCallsThisTurn.map((tc) => [tc.toolCallId, tc.args])),
        });

        // Reasoning blocks are only needed while the model is thinking — drop immediately.
        stripAllAssistantReasoning(context.messages as unknown[]);

        // Do NOT update cumulativeTokens here from raw context size — that
        // double-counts results that will be compacted before the next model call.
        // The next streamSimple() will set cumulativeTokens from usage.input_tokens
        // (line ~378), which reflects the COMPACTED prompt the model actually saw.
        // For the threshold check on the NEXT iteration we estimate post-compaction
        // size by simulating compaction on a clone (cheap — just walks the array).

        // A step is the billed unit — it re-sends the whole prefix — so a turn
        // calling one tool per step pays N times for work that could have gone
        // out in one request. Appended as a context step so it rides with the
        // next request rather than being re-sent from history.
        const widthNudge = resolveParallelWidthNudge({
          stepNumber: step,
          lastStepToolCalls: toolCallsThisTurn.length,
          nudgesUsed: widthNudgesIssued,
          maxSteps,
        });
        if (widthNudge) {
          widthNudgesIssued += 1;
          recordWidthNudge(toolContext?.turnMetrics);
          applyPlanContinuationStep(context, widthNudge.text);
        }

        step++;
        console.log(
          `[PiCodexToolLoop] Step ${step}: executed ${toolCallsThisTurn.length} tools, ` +
            `cumulative context: ~${Math.round(cumulativeTokens / 1000)}K tokens, ` +
            `total tool calls: ${totalToolCalls}` +
            (widthNudge ? `, width nudge -> ${widthNudge.target}` : ""),
        );
        // Tool results are in context and persisted; hand the floor back to
        // the user's follow-up instead of starting another model step.
        if (toolContext?.shouldYield?.()) {
          emitTurnEnd("yielded_to_user");
          break stepLoop;
        }
      } else {
        // Orphan drain — tools ran after stop/length; continue so the model sees results.
        // A "length" stop can cut a tool call mid-write: it sits in the message with no
        // toolcall_end, so it never ran and has no result. Anthropic rejects the next request
        // ("tool_use ids were found without tool_result blocks") and the turn ended there,
        // 4 plan steps short. Keep only the calls that ran.
        dropUnfinishedToolCalls(doneMessage, toolCallsThisTurn);
        appendToolTurnToContext(context, doneMessage, toolResults, cumulativeTokens, {
          registry: toolContext?.jevTrim,
          userMessage: toolContext?.userMessage,
          argsByCallId: new Map(toolCallsThisTurn.map((tc) => [tc.toolCallId, tc.args])),
        });
        stripAllAssistantReasoning(context.messages as unknown[]);
        step++;
        console.log(
          `[PiCodexToolLoop] Step ${step}: orphan drain executed ${toolCallsThisTurn.length} tool(s), continuing`,
        );
        continue stepLoop;
      }
    } else {
      // Cut off by the output cap while still thinking: no text, no tool
      // call. Ending here leaves the user a "no reply" note, and "continue"
      // replays the same plan into the same cap — so resume now, once.
      if (
        shouldRecoverFromLengthStop({
          finishReason: lastFinishReason,
          stepText,
          toolCallCount: toolCallsThisTurn.length,
          recoveriesUsed: lengthRecoveriesUsed,
          aborted: Boolean(streamOptions.signal?.aborted),
          textOnlyStep: textOnlyWrapUpStepUsed,
        })
      ) {
        lengthRecoveriesUsed += 1;
        lowEffortStep = true;
        console.warn(
          `[TurnEnd:length-recovery] ${JSON.stringify({
            ts: new Date().toISOString(),
            chatId: toolContext?.chatId ?? null,
            sessionId: streamOptions.sessionId,
            step,
            totalToolCalls,
          })}`,
        );
        // The cut-off message holds only reasoning, which the next request
        // could not replay anyway — the nudge goes on the existing context.
        applyPlanContinuationStep(context, LENGTH_STOP_RECOVERY_NUDGE);
        step++;
        continue stepLoop;
      }

      // Model stopped without pending tools. If an active plan still has
      // pending steps this is usually a stop mid-work, not a finished turn —
      // resume the loop (tools intact) instead of ending. Bounded by
      // MAX_PLAN_CONTINUATIONS_PER_TURN in the resolver.
      // A "length" stop counts too: the model ran out of output mid-work, which is
      // exactly a stop with plan steps left. Same bound as any other continuation.
      if (
        resolveModelStop &&
        !textOnlyWrapUpStepUsed &&
        !streamOptions.signal?.aborted &&
        finalMessage != null
      ) {
        let continuation: { nudge: string; pendingSteps: number } | null = null;
        try {
          continuation = await resolveModelStop({
            trailingText: stepText,
            step,
            totalToolCalls,
            continuationsUsed: planContinuationsUsed,
          });
        } catch (err) {
          // Never let the policy check break a turn that already succeeded.
          console.warn(
            `[PiCodexToolLoop] Plan continuation check failed:`,
            err instanceof Error ? err.message : err,
          );
        }

        if (continuation) {
          planContinuationsUsed += 1;
          console.warn(
            `[TurnEnd:plan-continuation] ${JSON.stringify({
              ts: new Date().toISOString(),
              chatId: toolContext?.chatId ?? null,
              sessionId: streamOptions.sessionId,
              step,
              totalToolCalls,
              pendingSteps: continuation.pendingSteps,
              continuation: planContinuationsUsed,
              trailingTextChars: stepText.trim().length,
            })}`,
          );
          // The assistant's own closing text must land in context before the
          // nudge, or the resumed step cannot see what it just said.
          appendToolTurnToContext(context, finalMessage, [], cumulativeTokens);
          applyPlanContinuationStep(context, continuation.nudge);
          stripAllAssistantReasoning(context.messages as unknown[]);
          step++;
          continue stepLoop;
        }
      }

      // Turn is done; post-stream wrap-up in AgentService adds user text if the
      // sequence ends on tool(s).
      emitTurnEnd(
        lastFinishReason === "length" ? "model_length" : "model_stop",
      );
      break stepLoop;
    }
  }

  if (!turnEndLogged) {
    emitTurnEnd("max_steps_exhausted");
  }
}

/**
 * Adapt a single pi-ai event to OurChunk (same logic as PiToAISDKAdapter but for one event)
 */
function adaptPiStreamToAISDKEvent(
  event: AssistantMessageEvent,
  accumulatedBilling?: PiAiBillingUsage,
): OurChunk | null {
  switch (event.type) {
    case "text_delta": {
      const delta = event.delta;
      if (typeof delta === "string" && delta.length > 0) {
        return { type: "text-delta", text: delta };
      }
      return null;
    }
    case "thinking_start":
      return { type: "reasoning-start" };
    case "thinking_delta": {
      const delta = event.delta;
      if (typeof delta === "string" && delta.length > 0) {
        return { type: "reasoning-delta", text: delta };
      }
      return null;
    }
    case "thinking_end":
      return { type: "reasoning-end" };
    case "toolcall_end": {
      const toolCall = event.toolCall;
      if (toolCall) {
        return {
          type: "tool-call",
          toolCallId: truncateToolCallId(toolCall.id),
          toolName: toolCall.name,
          args: toolCall.arguments ?? {},
        };
      }
      return null;
    }
    case "done": {
      const reason = event.reason ?? "stop";
      const finishReason =
        reason === "toolUse"
          ? "tool-calls"
          : reason === "length"
            ? "length"
            : "stop";
      
      const billing =
        accumulatedBilling &&
        (accumulatedBilling.promptTokens > 0 ||
          accumulatedBilling.completionTokens > 0 ||
          accumulatedBilling.cacheReadTokens > 0 ||
          accumulatedBilling.cacheWriteTokens > 0)
          ? accumulatedBilling
          : extractPiAiUsageFromDoneEvent(event);

      if (!billing) {
        return { type: "finish", finishReason };
      }

      return {
        type: "finish",
        finishReason,
        usage: {
          promptTokens: billing.promptTokens,
          completionTokens: billing.completionTokens,
          totalTokens: billing.totalTokens,
          cacheReadTokens: billing.cacheReadTokens,
          cacheWriteTokens: billing.cacheWriteTokens,
        },
      };
    }
    case "error":
      return {
        type: "error",
        error:
          (event as { error?: { errorMessage?: string } }).error
            ?.errorMessage ?? event,
      };
    default:
      return null;
  }
}
