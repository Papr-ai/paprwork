import { streamText } from "ai";
import type { LanguageModel, ModelMessage } from "ai";
import type { StreamChunk } from "../../../core/types/index.js";
import {
  orchestrateModelStream,
  type StreamOrchestratorResult,
} from "./streamOrchestrator.js";
import { explainPostStreamWrapUp } from "./turnEndDiagnostics.js";

export const WRAP_UP_AFTER_ORPHAN_DRAIN =
  "[SYSTEM: You emitted tool calls then stopped before they could run. They have now been executed. " +
  "Provide your final user-facing response — summarize what you accomplished and answer the user. " +
  "Do not call more tools unless strictly necessary.]";

export const WRAP_UP_AFTER_TOOLS_NO_TEXT =
  "[SYSTEM: This turn is complete. Your last action was a tool call with no closing message. " +
  "Write a brief user-facing summary of what you accomplished. Do not plan further edits, " +
  "do not say you will update files next, and do not call tools.]";

/**
 * Used instead of WRAP_UP_AFTER_TOOLS_NO_TEXT when the plan still has pending
 * steps. The terminal wording above would tell the user the work was finished
 * when it was not, so this asks for an honest status instead.
 */
export const WRAP_UP_WITH_PLAN_INCOMPLETE =
  "[SYSTEM: Your last action was a tool call with no closing message, and your plan still has " +
  "unfinished steps. Write a brief user-facing status: what you completed, what is still " +
  "outstanding, and what you need in order to finish. Do not claim the task is complete, " +
  "and do not call tools.]";

/** Lead-in when the model retried the same tool+args too many times. */
export function buildRepetitionRecoveryLead(
  toolName: string,
  repetitions: number,
): string {
  return (
    `[SYSTEM: Your identical ${toolName} call was repeated ${repetitions} times without progress. ` +
    `Do NOT retry that exact call — use edit_file, split into smaller files, or fix validation/schema issues.`
  );
}

export function buildRepetitionRecoveryTextOnlyNudge(
  toolName: string,
  repetitions: number,
): string {
  return (
    `${buildRepetitionRecoveryLead(toolName, repetitions)} ` +
    `Write a brief user-facing explanation of what blocked you and what you will try next ` +
    `(or ask one direct question). Do not call tools.]`
  );
}

export function buildRepetitionRecoveryPlanNudge(
  toolName: string,
  repetitions: number,
  planNudge: string,
): string {
  return `${buildRepetitionRecoveryLead(toolName, repetitions)}]\n\n${planNudge}`;
}

/** Queue one continuation step with tools left intact so the loop keeps working. */
export function applyPlanContinuationStep(
  context: { messages: unknown[] },
  nudge: string,
): void {
  context.messages.push({
    role: "user",
    content: nudge,
  });
}

/** Disable tools and queue one text-only model step (memory pressure or hard limits). */
export function applyForcedTextOnlyWrapUpStep(
  context: { messages: unknown[]; tools?: unknown[] },
  systemMessage: string,
): void {
  context.tools = [];
  context.messages.push({
    role: "user",
    content: systemMessage,
  });
}

/**
 * After the assistant stream has fully finished (turn done): add one text-only
 * summary when the visible sequence ends on tool call(s) with no trailing text.
 *
 * Forced text-only wrap-up (memory / tool limits) is handled inside the pi tool
 * loop — not here.
 */
export function shouldRequestWrapUpSummary(args: {
  sequence: Array<{ type: string; data: unknown }>;
  toolCallCount: number;
  aborted: boolean;
  isWrapUpContinuation: boolean;
  providerStreamFailed?: boolean;
  yieldedToUser?: boolean;
}): boolean {
  return explainPostStreamWrapUp(args).requested;
}

/**
 * Merge a continuation's full result — text, thinking, tools and sequence — so
 * the resumed work persists as one assistant turn and renders in one card.
 *
 * Token usage is not carried here: it arrives on stream chunks rather than in this
 * result, and the caller accumulates it across streams. See turnUsageAccounting.ts.
 */
export function mergeContinuationIntoState(
  base: StreamOrchestratorResult,
  continuation: StreamOrchestratorResult,
): StreamOrchestratorResult {
  const trimmed = continuation.assistantText.trim();
  const separator = base.assistantText.trim() && trimmed ? "\n\n" : "";

  return {
    assistantText: base.assistantText + separator + trimmed,
    thinkingText: base.thinkingText + continuation.thinkingText,
    toolCalls: [...base.toolCalls, ...continuation.toolCalls],
    toolResults: [...base.toolResults, ...continuation.toolResults],
    sequence: [...base.sequence, ...continuation.sequence],
  };
}

export function mergeWrapUpTextIntoState(
  base: StreamOrchestratorResult,
  wrapUpText: string,
): StreamOrchestratorResult {
  const trimmed = wrapUpText.trim();
  if (!trimmed) {
    return base;
  }

  const separator = base.assistantText.trim() ? "\n\n" : "";
  return {
    ...base,
    assistantText: base.assistantText + separator + trimmed,
    sequence: [...base.sequence, { type: "text", data: trimmed }],
  };
}

type AiSdkWrapUpArgs = {
  aiSdkResult: {
    response: PromiseLike<{ messages: ModelMessage[] }>;
  };
  streamTextOptions: {
    model: LanguageModel;
    [key: string]: unknown;
  };
  chatId: string;
  apiKeys: string[];
  provider: string;
  abortSignal: AbortSignal;
  /** Defaults to the terminal wording; pass WRAP_UP_WITH_PLAN_INCOMPLETE when steps remain. */
  wrapUpMessage?: string;
};

/** The conversation the AI SDK turn was started with (prompt + history). */
function priorMessages(options: { [key: string]: unknown }): ModelMessage[] {
  return Array.isArray(options.messages) ? (options.messages as ModelMessage[]) : [];
}

/** What the model reads for a tool call that never produced a result. */
export const TOOL_DID_NOT_RUN =
  "[This tool did not run, so there is no result. It may not be available for this model. " +
  "Do not assume it succeeded. Use another tool if you still need this.]";

/**
 * Make a tool result's JSON value plain JSON.
 *
 * Tool results in `response.messages` hold the live object a tool returned.
 * The first request never re-validates them, but a continuation sends them back
 * through streamText, which checks every message against ModelMessage[]. A
 * Date, NaN, or function anywhere in the value fails that check and the whole
 * turn dies with "The messages do not match the ModelMessage[] schema."
 * A JSON round-trip turns those into what the provider would have received
 * anyway (ISO strings, null, dropped keys).
 */
function toPlainJson(value: unknown): unknown {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : JSON.parse(text);
  } catch {
    return String(value);
  }
}

function withPlainJsonResults(message: ModelMessage): ModelMessage {
  if (message.role !== "tool") return message;
  let changed = false;
  const content = message.content.map((part) => {
    if (
      part.type === "tool-result" &&
      (part.output.type === "json" || part.output.type === "error-json")
    ) {
      changed = true;
      return {
        ...part,
        output: { ...part.output, value: toPlainJson(part.output.value) },
      } as typeof part;
    }
    return part;
  });
  return changed ? { ...message, content } : message;
}

/**
 * Give every tool call a result before the messages are sent back.
 *
 * A step can end with a tool call that nothing executed: for example a native
 * provider tool (google_search) that the SDK dropped from the request as
 * unsupported for the model, which the model called anyway because the system
 * prompt describes it. `response.messages` then holds the call with no result,
 * and the AI SDK refuses to send that back (MissingToolResultsError), which
 * failed the whole turn. Fill the gap with an explicit "did not run" result.
 */
export function fillMissingToolResults(messages: ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = withPlainJsonResults(messages[i]);
    out.push(message);
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;

    const pending = new Map<string, string>();
    for (const part of message.content) {
      if (part.type === "tool-call" && !part.providerExecuted) {
        pending.set(part.toolCallId, part.toolName);
      }
    }
    // Keep the results that did arrive in place; the filler goes after them.
    while (i + 1 < messages.length) {
      const next = withPlainJsonResults(messages[i + 1]);
      if (next.role !== "tool") break;
      for (const part of next.content) {
        if (part.type === "tool-result") pending.delete(part.toolCallId);
      }
      out.push(next);
      i++;
    }
    if (pending.size === 0) continue;

    out.push({
      role: "tool",
      content: [...pending].map(([toolCallId, toolName]) => ({
        type: "tool-result" as const,
        toolCallId,
        toolName,
        output: { type: "error-text" as const, value: TOOL_DID_NOT_RUN },
      })),
    });
  }
  return out;
}

/** Text-only continuation after AI SDK stream ends on tools without a user reply. */
export async function* runAiSdkWrapUpContinuation(
  args: AiSdkWrapUpArgs,
): AsyncGenerator<
  StreamChunk & { chatId: string },
  StreamOrchestratorResult | null,
  undefined
> {
  const response = await args.aiSdkResult.response;
  // response.messages holds only what the model produced this turn. Without
  // the original prompt in front, the history opens on a model tool call,
  // which Gemini rejects ("function call turn comes immediately after a user
  // turn"). Keep the conversation the turn started from.
  const wrapUpMessages: ModelMessage[] = [
    ...priorMessages(args.streamTextOptions),
    ...fillMissingToolResults(response.messages),
    {
      role: "user",
      content: args.wrapUpMessage ?? WRAP_UP_AFTER_TOOLS_NO_TEXT,
    },
  ];

  const wrapUpResult = streamText({
    ...args.streamTextOptions,
    messages: wrapUpMessages,
    tools: {},
    abortSignal: args.abortSignal,
  });

  let fullStream: AsyncIterable<unknown> = wrapUpResult.fullStream;
  if (args.provider === "groq" || args.provider === "openrouter") {
    const { adaptGroqAISDKFullStream } = await import(
      "../../utils/groqProvider.js"
    );
    fullStream = adaptGroqAISDKFullStream(wrapUpResult.fullStream);
  } else if (args.provider === "moonshot") {
    const { adaptMoonshotAISDKFullStream } = await import(
      "../../utils/moonshotProvider.js"
    );
    fullStream = adaptMoonshotAISDKFullStream(wrapUpResult.fullStream);
  }

  const iterator = orchestrateModelStream(fullStream, args.chatId, args.apiKeys, {
    textBufferMin: args.provider === "groq" || args.provider === "moonshot" || args.provider === "openrouter" ? 1 : undefined,
  });

  while (true) {
    const next = await iterator.next();
    if (next.done) {
      const wrapUpText = next.value.assistantText.trim();
      if (!wrapUpText) {
        return null;
      }
      return next.value;
    }
    yield next.value;
  }
}

type AiSdkPlanContinuationArgs = {
  /** Conversation so far, from the finished stream's response. */
  messages: ModelMessage[];
  nudge: string;
  /** Spread as-is so tools, stopWhen and prepareStep stay in force. */
  streamTextOptions: {
    model: LanguageModel;
    [key: string]: unknown;
  };
  chatId: string;
  apiKeys: string[];
  provider: string;
  abortSignal: AbortSignal;
};

/**
 * Resume an AI SDK turn that stopped with plan work outstanding.
 *
 * Unlike the wrap-up runners this keeps tools enabled, so the model can
 * actually do the remaining work rather than narrate it. The AI SDK runs its
 * own tool loop, so one call can span many steps.
 */
export async function* runAiSdkPlanContinuation(
  args: AiSdkPlanContinuationArgs,
): AsyncGenerator<
  StreamChunk & { chatId: string },
  { state: StreamOrchestratorResult; messages: ModelMessage[] } | null,
  undefined
> {
  const sent: ModelMessage[] = [
    ...fillMissingToolResults(args.messages),
    { role: "user", content: args.nudge },
  ];
  const result = streamText({
    ...args.streamTextOptions,
    messages: sent,
    abortSignal: args.abortSignal,
  });

  let fullStream: AsyncIterable<unknown> = result.fullStream;
  if (args.provider === "groq" || args.provider === "openrouter") {
    const { adaptGroqAISDKFullStream } = await import(
      "../../utils/groqProvider.js"
    );
    fullStream = adaptGroqAISDKFullStream(result.fullStream);
  } else if (args.provider === "moonshot") {
    const { adaptMoonshotAISDKFullStream } = await import(
      "../../utils/moonshotProvider.js"
    );
    fullStream = adaptMoonshotAISDKFullStream(result.fullStream);
  }

  const iterator = orchestrateModelStream(fullStream, args.chatId, args.apiKeys, {
    textBufferMin:
      args.provider === "groq" || args.provider === "moonshot" || args.provider === "openrouter" ? 1 : undefined,
  });

  while (true) {
    const next = await iterator.next();
    if (next.done) {
      const state = next.value;
      const producedWork =
        state.assistantText.trim().length > 0 || state.toolCalls.length > 0;
      if (!producedWork) {
        return null;
      }
      const response = await result.response;
      // Return the whole thread, not just this call's output, so the next
      // continuation still starts from the user's prompt.
      return { state, messages: [...sent, ...response.messages] };
    }
    yield next.value;
  }
}

type PiAiWrapUpArgs = {
  piContext: { messages: unknown[] };
  streamSimple: (
    model: unknown,
    context: unknown,
    options: unknown,
  ) => AsyncIterable<unknown>;
  piModel: unknown;
  streamOpts: unknown;
  chatId: string;
  apiKeys: string[];
  abortSignal: AbortSignal;
  /** Defaults to the terminal wording; pass WRAP_UP_WITH_PLAN_INCOMPLETE when steps remain. */
  wrapUpMessage?: string;
  /** Returns the current subscription token when the one in streamOpts was replaced. */
  refreshAuth?: (rejected?: string) => Promise<string | null>;
};

/** Text-only continuation for pi-ai when the tool loop did not produce a summary. */
export async function* runPiAiWrapUpContinuation(
  args: PiAiWrapUpArgs,
): AsyncGenerator<
  StreamChunk & { chatId: string },
  StreamOrchestratorResult | null,
  undefined
> {
  // Built fresh rather than pushed onto the shared context, so a text-first
  // retry (agent/finalReplyGuarantee.ts) sends one instruction, not two
  // stacked user turns.
  const contextWithoutTools = {
    ...args.piContext,
    messages: [
      ...args.piContext.messages,
      {
        role: "user",
        content: args.wrapUpMessage ?? WRAP_UP_AFTER_TOOLS_NO_TEXT,
      },
    ],
    tools: [],
  };

  const { adaptPiStreamToAISDK } = await import(
    "../providers/PiToAISDKAdapter.js"
  );

  const streamOptsRecord =
    typeof args.streamOpts === "object" && args.streamOpts !== null
      ? (args.streamOpts as Record<string, unknown>)
      : {};

  // These options were copied before the turn started, so a background token
  // refresh leaves them holding a revoked token: recover once, like the loop.
  const { streamWithTokenRetry } = await import(
    "../providers/oauthRevokedRetry.js"
  );
  const piStream = streamWithTokenRetry(
    (options) =>
      args.streamSimple(
        args.piModel,
        contextWithoutTools,
        options,
      ) as AsyncIterable<import("@mariozechner/pi-ai").AssistantMessageEvent>,
    { ...streamOptsRecord, signal: args.abortSignal },
    args.refreshAuth,
    // Keep the adopted token on the options the caller holds, so a text-first
    // retry (or anything else built from them) does not start on the refused one.
    (token) => {
      streamOptsRecord.apiKey = token;
    },
  );

  const fullStream = adaptPiStreamToAISDK(
    piStream as AsyncIterable<import("@mariozechner/pi-ai").AssistantMessageEvent>,
  );
  const iterator = orchestrateModelStream(fullStream, args.chatId, args.apiKeys);

  while (true) {
    const next = await iterator.next();
    if (next.done) {
      const wrapUpText = next.value.assistantText.trim();
      if (!wrapUpText) {
        return null;
      }
      return next.value;
    }
    yield next.value;
  }
}
