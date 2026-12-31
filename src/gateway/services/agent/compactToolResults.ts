import { compactDuplicateReads } from "./repeatedReadDedup.js";
import {
  ABSOLUTE_TOOL_RESULT_MAX_CHARS,
  HISTORY_TOOL_RESULT_MAX_CHARS,
  resolveMidTurnToolResultCharLimit,
  truncateToCharLimit,
} from "./toolResultTruncation.js";
import { getToolResultTruncationSettings } from "./toolResultTruncationSettings.js";
import {
  assembleJevTrim,
  buildTrimGoal,
  isJevTrimEligible,
  scheduleJevTrim,
  settledJevTrim,
  trimBudgetFor,
  JEV_TRIM_LOOKBACK_THRESHOLD,
  type JevTrimRegistry,
} from "./jevToolResultTrim.js";
import {
  recordToolTrimApplied,
  recordToolTrimCut,
  recordToolTrimFallback,
  type TurnMetrics,
} from "./turnMetrics.js";
import { buildTruncationSuffix } from "./toolResultTruncation.js";
import {
  COMPACTION_PRESSURE_RATIO,
  MID_TURN_INLINE_FLOOR_CHARS,
  resolveStaleLengthAllowance,
  shouldCompactMidTurn,
} from "./compactionPressure.js";

/**
 * Compact Stale Tool Results
 *
 * Truncates tool results that the model has already seen and responded to,
 * while keeping the most recent batch of results at full fidelity.
 *
 * A tool result is "fresh" if the model has NOT yet produced a response after
 * seeing it. The moment the next assistant message exists, the batch becomes "stale".
 *
 * Cross-turn category limits (file reads full, bash truncated): toolResultTruncation.ts,
 * docs/TOOL_RESULT_TRUNCATION_STRATEGY.md
 *
 * Stale-batch compaction uses the same per-tool categories: file reads stay up to
 * ABSOLUTE_TOOL_RESULT_MAX_CHARS even in older batches (fixes re-read loops mid-turn).
 *
 * Works with both message formats:
 * - Pi-ai: { role: "toolResult", content: [{ type: "text", text }] }
 * - AI SDK 6: { role: "tool", content: [{ type: "tool-result", output: { type, value } }] }
 * - AI SDK 5 (legacy): { role: "tool", content: [{ type: "tool-result", result }] }
 *
 * IMPORTANT: This should be called on a CLONED messages array right before
 * sending to the model. Never mutate persisted history.
 */

export interface CompactOpts {
  /** Number of most-recent tool batches to keep at full size. Default: 1 */
  keepLastBatches?: number;
  /** Max chars per stale tool result. Default: 2000 (~500 tokens) */
  maxStaleLength?: number;
  /** Hard cap per fresh result (~10K tokens). Default: ABSOLUTE_TOOL_RESULT_MAX_CHARS */
  maxFreshLength?: number;
  /**
   * When set, stale tool results use this exact char limit for every tool
   * (including file reads). Used under stream memory pressure.
   */
  forceStaleMaxLen?: number;
  /**
   * History token budget for this model call. Compaction is skipped while the
   * context sits comfortably inside it — see {@link shouldCompactMidTurn}.
   * Omit only when the caller genuinely cannot know it; omitting compacts
   * unconditionally, as this function always used to.
   */
  historyTokenBudget?: number;
  /**
   * JEV_TOOL_TRIM experiment: when a stale bash result has a resolved Jev
   * plan, replace head+tail with the Jev-selected excerpt. Unresolved / null
   * plans fall through to head+tail.
   */
  jevTrim?: JevTrimRegistry;
  turnMetrics?: TurnMetrics;
}

/** Stale batches beyond this many recent tool steps stay full before mid-turn cuts. */
export const DEFAULT_KEEP_LAST_BATCHES = 3;

const DEFAULTS: Required<
  Pick<CompactOpts, "keepLastBatches" | "maxStaleLength" | "maxFreshLength">
> = {
  keepLastBatches: DEFAULT_KEEP_LAST_BATCHES,
  maxStaleLength: 2000,
  maxFreshLength: ABSOLUTE_TOOL_RESULT_MAX_CHARS,
};

/**
 * Find indices of assistant messages that contain tool calls.
 * Each such message marks the start of a "tool batch" — the tool results
 * that follow it (before the next assistant message) are one logical unit.
 */
function findToolBatchBoundaries(messages: any[]): number[] {
  const indices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    // AI SDK format: content array with tool-call blocks
    if (Array.isArray(m.content)) {
      const hasToolCall = m.content.some(
        (b: any) =>
          b.type === "tool_use" ||      // Anthropic native
          b.type === "tool-call" ||      // AI SDK
          b.type === "tool_call" ||      // OpenAI-style
          b.type === "toolCall",         // pi-ai (Mario's) — camelCase
      );
      if (hasToolCall) {
        indices.push(i);
        continue;
      }
    }
    // AI SDK also uses top-level toolInvocations
    if (Array.isArray(m.toolInvocations) && m.toolInvocations.length > 0) {
      indices.push(i);
    }
  }
  return indices;
}

/**
 * Truncate a string to maxLen, appending an actionable recovery hint when possible.
 */
function truncateStr(
  s: string,
  maxLen: number,
  toolCallId?: string,
  toolName?: string,
  inlineFloor = 0,
): string {
  const allowance = resolveStaleLengthAllowance(s.length, maxLen, inlineFloor);
  if (s.length <= allowance) return s;
  if (toolCallId && toolName) {
    return truncateToCharLimit(s, maxLen, toolCallId, toolName);
  }
  const elided = s.length - maxLen;
  return `${s.substring(0, maxLen)}\n\n[… ${elided.toLocaleString()} chars truncated]`;
}

type ToolResultPart = {
  type: "tool-result";
  result?: unknown;
  output?: { type: string; value: unknown };
};

function readToolResultString(part: ToolResultPart): string | undefined {
  if (part.output?.type === "text" && typeof part.output.value === "string") {
    return part.output.value;
  }
  if (part.output?.type === "json" && part.output.value !== undefined) {
    return JSON.stringify(part.output.value);
  }
  if (typeof part.result === "string") {
    return part.result;
  }
  if (part.result !== undefined && part.result !== null) {
    return JSON.stringify(part.result);
  }
  return undefined;
}

function writeToolResultString(part: ToolResultPart, value: string): void {
  part.output = { type: "text", value };
  delete part.result;
}

function resolveEffectiveMaxLen(toolName: string | undefined, maxLen: number): number {
  return resolveMidTurnToolResultCharLimit(toolName, maxLen);
}

/**
 * Apply a character limit to a single tool result message (in-place).
 * Handles both pi-ai and AI SDK message formats.
 *
 * @returns true when something was actually shortened. Visiting a message is
 * not the same as cutting it — most visits are no-ops now that short results
 * stay inline, and a counter that conflated the two would misreport the effect.
 */
function truncateToolMessage(
  msg: any,
  maxLen: number,
  useExactMaxLen = false,
): boolean {
  const toolCallId =
    typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
  const messageToolName =
    typeof msg.toolName === "string" ? msg.toolName : undefined;

  // Under memory pressure the caller wants maximum reduction, so the floor that
  // protects short results from a pointer round-trip does not apply.
  const inlineFloor = useExactMaxLen ? 0 : MID_TURN_INLINE_FLOOR_CHARS;

  let shortened = false;

  // Pi-ai format: { role: "toolResult", content: [{ type: "text", text }] }
  if (msg.role === "toolResult" && Array.isArray(msg.content)) {
    const effectiveMaxLen = useExactMaxLen
      ? maxLen
      : resolveEffectiveMaxLen(messageToolName, maxLen);
    for (const part of msg.content) {
      if (part.type === "text" && typeof part.text === "string") {
        const next = truncateStr(
          part.text,
          effectiveMaxLen,
          toolCallId ?? msg.tool_call_id,
          messageToolName ?? msg.toolName,
          inlineFloor,
        );
        if (next !== part.text) {
          shortened = true;
          part.text = next;
        }
      }
    }
    return shortened;
  }

  // AI SDK format: { role: "tool", content: [{ type: "tool-result", output | result }] }
  if (msg.role === "tool" && Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part.type === "tool-result") {
        const toolPart = part as ToolResultPart & {
          toolCallId?: string;
          toolName?: string;
        };
        const partToolCallId = toolPart.toolCallId ?? toolCallId;
        const partToolName = toolPart.toolName ?? messageToolName ?? "unknown";
        const effectiveMaxLen = useExactMaxLen
          ? maxLen
          : resolveEffectiveMaxLen(partToolName, maxLen);
        const current = readToolResultString(toolPart);
        if (current !== undefined) {
          const next = truncateStr(
            current,
            effectiveMaxLen,
            partToolCallId,
            partToolName,
            inlineFloor,
          );
          if (next !== current) {
            shortened = true;
          }
          writeToolResultString(toolPart, next);
        } else if (
          toolPart.result &&
          typeof toolPart.result === "object" &&
          !Array.isArray(toolPart.result)
        ) {
          const changedFields = truncateObjectStrings(
            toolPart.result as Record<string, unknown>,
            effectiveMaxLen,
            partToolCallId,
            partToolName,
            0,
            inlineFloor,
          );
          if (changedFields > 0) {
            shortened = true;
          }
        }
      }
    }
    return shortened;
  }

  return shortened;
}

/**
 * Recursively truncate long string values in an object.
 * Only goes 2 levels deep to avoid pathological nesting.
 */
function truncateObjectStrings(
  obj: Record<string, unknown>,
  maxLen: number,
  toolCallId?: string,
  toolName?: string,
  depth = 0,
  inlineFloor = 0,
): number {
  if (depth > 2 || !obj || typeof obj !== "object") return 0;
  let changed = 0;
  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (typeof val === "string") {
      const next = truncateStr(val, maxLen, toolCallId, toolName, inlineFloor);
      if (next !== val) changed += 1;
      obj[key] = next;
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      changed += truncateObjectStrings(
        val as Record<string, unknown>,
        maxLen,
        toolCallId,
        toolName,
        depth + 1,
        inlineFloor,
      );
    }
  }
  return changed;
}

/**
 * Check if a message is a tool result (either format).
 */
/**
 * Replace a stale pi-ai bash result with its Jev-selected excerpt. Returns
 * false (and records a fallback when the plan failed) when head+tail should
 * run instead. Idempotent: a message already trimmed is left alone.
 */
/** One fallback per result, not per compaction pass (was inflating 19K×). */
function countFallbackOnce(reg: JevTrimRegistry, toolCallId: string | undefined, metrics?: TurnMetrics): void {
  const key = toolCallId ?? "";
  if (reg.fallbacksCounted?.has(key)) return;
  reg.fallbacksCounted?.add(key);
  recordToolTrimFallback(metrics);
}

/** The single text body of a tool result in either message format, with a setter. */
function jevTrimTarget(
  msg: any,
): { toolCallId?: string; toolName: string; text: string; set: (t: string) => void } | null {
  if (msg.role === "toolResult" && Array.isArray(msg.content)) {
    const part = msg.content.find((p: any) => p.type === "text" && typeof p.text === "string");
    if (!part) return null;
    return {
      toolCallId: typeof msg.toolCallId === "string" ? msg.toolCallId : undefined,
      toolName: typeof msg.toolName === "string" ? msg.toolName : "bash",
      text: part.text,
      set: (t) => { part.text = t; },
    };
  }
  if (msg.role === "tool" && Array.isArray(msg.content)) {
    const parts = msg.content.filter((p: any) => p.type === "tool-result");
    if (parts.length !== 1) return null;
    const part = parts[0] as ToolResultPart & { toolCallId?: string; toolName?: string };
    const text = readToolResultString(part);
    if (text === undefined) return null;
    return {
      toolCallId: part.toolCallId,
      toolName: part.toolName ?? "unknown",
      text,
      set: (t) => writeToolResultString(part, t),
    };
  }
  return null;
}

/**
 * Start scoring for a result the tool loop did not schedule (the AI SDK path
 * has no per-result hook). Compaction sees every result while it is still
 * fresh, ≥3 steps before it can go stale, so the plan is usually settled by then.
 */
function scheduleJevTrimFromMessage(msg: any, reg: JevTrimRegistry): void {
  if (reg.arm !== "treatment") return;
  const t = jevTrimTarget(msg);
  if (!t?.toolCallId || reg.plans.has(t.toolCallId)) return;
  scheduleJevTrim(reg, t.toolCallId, t.toolName, t.text, buildTrimGoal(reg.userMessage ?? "", ""));
}

function applyJevTrim(msg: any, reg: JevTrimRegistry, metrics?: TurnMetrics): boolean {
  if (msg.__jevTrimmed) return true;
  const t = jevTrimTarget(msg);
  if (!t) return false;
  const { toolCallId, toolName } = t;
  const plan = settledJevTrim(reg, toolCallId);
  if (plan === undefined) return false;
  if (plan === null) {
    countFallbackOnce(reg, toolCallId, metrics);
    return false;
  }
  const before = t.text;
  const budget = trimBudgetFor(plan);
  // Same inline floor as head+tail: short results stay whole either way.
  if (before.length <= resolveStaleLengthAllowance(before.length, budget)) return false;
  const suffix = buildTruncationSuffix(before.length, toolCallId ?? "", toolName);
  const next = assembleJevTrim(plan, budget, suffix);
  if (!next) {
    countFallbackOnce(reg, toolCallId, metrics);
    return false;
  }
  t.set(next);
  msg.__jevTrimmed = true;
  recordToolTrimApplied(metrics, {
    charsBefore: before.length,
    charsAfter: next.length,
    jevMs: plan.jevMs,
    lookback: plan.lookback >= JEV_TRIM_LOOKBACK_THRESHOLD,
  });
  return true;
}

function isToolResultMessage(msg: any): boolean {
  return msg.role === "toolResult" || msg.role === "tool";
}

/**
 * Compact stale tool results in a messages array.
 *
 * Call this on a CLONED array right before sending to the model.
 * Fresh results (most recent batch) stay full; stale results get truncated.
 *
 * @param messages - The messages array to compact (will be mutated)
 * @param opts - Compaction options
 */
export interface CompactStats {
  /** True when the pressure gate declined to run — distinct from running and cutting nothing. */
  skipped: boolean;
  totalBatches: number;
  freshBatches: number;
  staleBatches: number;
  /** Stale results actually shortened — not stale results visited. */
  staleResultsTruncated: number;
  /** Stale results left whole because they were under the inline floor. */
  staleResultsLeftInline: number;
  freshResultsCapped: number;
  bytesBefore: number;
  bytesAfter: number;
}

/**
 * Characters the model will be charged for, as far as we can see them.
 *
 * Tool *call* arguments are counted as well as tool *results*: a `write_file`
 * call carries the whole file body in its arguments, and counting only what
 * came back made everything the agent sent free. On real chat data those
 * arguments are around a quarter of the result volume, so omitting them was a
 * standing 1.25× underestimate on top of the `chars/4` ratio itself.
 */
function approxBytes(messages: any[]): number {
  let n = 0;
  for (const m of messages) {
    if (!m) continue;
    if (typeof m.content === "string") { n += m.content.length; continue; }
    if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (typeof p?.text === "string") n += p.text.length;
        else {
          const toolPart = p as ToolResultPart | undefined;
          const resultStr =
            toolPart?.type === "tool-result"
              ? readToolResultString(toolPart)
              : undefined;
          if (resultStr !== undefined) n += resultStr.length;
          else n += approxToolCallBytes(p);
        }
      }
    }
  }
  return n;
}

/**
 * Argument size of a tool call, across both message formats.
 *
 * AI SDK v6 puts them on `input`, pi-ai on `arguments` or `args`. A string is
 * measured directly rather than re-serialised, since it is already the wire
 * form and `JSON.stringify` would add escaping the provider does not bill.
 */
function approxToolCallBytes(part: unknown): number {
  if (!part || typeof part !== "object") return 0;
  const candidate = part as { type?: unknown; [key: string]: unknown };
  if (candidate.type !== "tool-call" && candidate.type !== "tool_use") return 0;
  const args = candidate.input ?? candidate.arguments ?? candidate.args;
  if (args === undefined || args === null) return 0;
  if (typeof args === "string") return args.length;
  try {
    return JSON.stringify(args).length;
  } catch {
    return 0;
  }
}

export function estimateMessagesTokens(messages: any[]): number {
  // ~4 chars per token for English-ish content
  return Math.ceil(approxBytes(messages) / 4);
}

const STALE_REASONING_OMITTED = "[Prior reasoning omitted to save memory]";

type PiAssistantContentPart = {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
};

function isAssistantMessage(msg: unknown): msg is Record<string, unknown> {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { role?: unknown }).role === "assistant"
  );
}

function stripReasoningFromAssistantMessage(msg: Record<string, unknown>): number {
  let removedParts = 0;

  if (typeof msg.thinking === "string" && msg.thinking.length > 0) {
    msg.thinking = STALE_REASONING_OMITTED;
    removedParts += 1;
  }

  if (Array.isArray(msg.content)) {
    const nextContent: PiAssistantContentPart[] = [];
    let contentChanged = false;
    for (const part of msg.content as PiAssistantContentPart[]) {
      const partType = part?.type;
      if (
        partType === "thinking" ||
        partType === "reasoning" ||
        partType === "thinking_delta"
      ) {
        contentChanged = true;
        removedParts += 1;
        continue;
      }
      nextContent.push(part);
    }
    if (contentChanged) {
      msg.content = nextContent;
    }
  }

  return removedParts;
}

/**
 * Strip reasoning/thinking from every assistant message (including the latest).
 * Call after each tool step — the model no longer needs prior reasoning blocks.
 */
export function stripAllAssistantReasoning(
  messages: unknown[],
): { strippedMessages: number; removedParts: number } {
  let strippedMessages = 0;
  let removedParts = 0;

  for (const msg of messages) {
    if (!isAssistantMessage(msg)) {
      continue;
    }
    const removed = stripReasoningFromAssistantMessage(msg);
    if (removed > 0) {
      strippedMessages += 1;
      removedParts += removed;
    }
  }

  if (strippedMessages > 0) {
    console.log(
      `[stripAllAssistantReasoning] Stripped reasoning from ${strippedMessages} assistant message(s) ` +
        `(${removedParts} part(s) removed)`,
    );
  }

  return { strippedMessages, removedParts };
}

/**
 * Aggressive mid-turn compaction when stream memory is high (~300MB+ delta).
 * Strips all reasoning and truncates stale tool results (including file reads).
 */
export function compactMidTurnContextForMemoryPressure(
  messages: unknown[],
  opts: CompactOpts = {},
): CompactStats {
  stripAllAssistantReasoning(messages);
  return compactStaleToolResults(messages, {
    ...opts,
    keepLastBatches: opts.keepLastBatches ?? 1,
    forceStaleMaxLen: opts.forceStaleMaxLen ?? HISTORY_TOOL_RESULT_MAX_CHARS,
  });
}

/**
 * Remove or shrink reasoning/thinking blocks from assistant messages the model
 * has already acted on (same batch boundary as compactStaleToolResults).
 */
export function compactStaleAssistantReasoning(
  messages: unknown[],
  opts: CompactOpts = {},
): { strippedMessages: number; removedParts: number } {
  const o = { ...DEFAULTS, ...opts };
  const batchStarts = findToolBatchBoundaries(messages);
  if (batchStarts.length === 0) {
    return { strippedMessages: 0, removedParts: 0 };
  }

  const freshCutoffIdx =
    batchStarts.length > o.keepLastBatches
      ? batchStarts[batchStarts.length - o.keepLastBatches]
      : -1;

  if (freshCutoffIdx < 0) {
    return { strippedMessages: 0, removedParts: 0 };
  }

  let strippedMessages = 0;
  let removedParts = 0;

  for (let i = 0; i < freshCutoffIdx; i += 1) {
    const msg = messages[i];
    if (!isAssistantMessage(msg)) {
      continue;
    }

    const removed = stripReasoningFromAssistantMessage(msg);
    if (removed > 0) {
      strippedMessages += 1;
      removedParts += removed;
    }
  }

  if (strippedMessages > 0) {
    console.log(
      `[compactStaleAssistantReasoning] Stripped reasoning from ${strippedMessages} stale assistant message(s) ` +
        `(${removedParts} part(s) removed)`,
    );
  }

  return { strippedMessages, removedParts };
}

export function compactStaleToolResults(
  messages: any[],
  opts: CompactOpts = {},
): CompactStats {
  const truncationSettings = getToolResultTruncationSettings();
  const bytesBefore = approxBytes(messages);
  const batchStarts = findToolBatchBoundaries(messages);
  const stats: CompactStats = {
    skipped: false,
    totalBatches: batchStarts.length,
    freshBatches: 0,
    staleBatches: 0,
    staleResultsTruncated: 0,
    staleResultsLeftInline: 0,
    freshResultsCapped: 0,
    bytesBefore,
    bytesAfter: bytesBefore,
  };

  // Score results early (idempotent) so plans are settled by the time pressure
  // makes them stale — including on paths with no per-result tool-loop hook.
  if (opts.jevTrim?.arm === "treatment") {
    for (const msg of messages) {
      if (isToolResultMessage(msg)) scheduleJevTrimFromMessage(msg, opts.jevTrim);
    }
  }

  if (!truncationSettings.midTurnCompactionEnabled) {
    console.log(`[compactToolResults] skipped (mid-turn compaction off)`);
    return { ...stats, skipped: true };
  }

  // Nothing to save while the context still fits the budget comfortably, and
  // every cut risks a recovery fetch that costs a whole extra step.
  if (opts.historyTokenBudget !== undefined) {
    const estimatedTokens = estimateMessagesTokens(messages);
    if (
      !shouldCompactMidTurn({
        estimatedTokens,
        historyTokenBudget: opts.historyTokenBudget,
      })
    ) {
      console.log(
        `[compactToolResults] skipped — ~${Math.round(estimatedTokens / 1000)}K of ` +
          `~${Math.round(opts.historyTokenBudget / 1000)}K budget ` +
          `(${Math.round((estimatedTokens / opts.historyTokenBudget) * 100)}% full, ` +
          `compaction starts at ${Math.round(COMPACTION_PRESSURE_RATIO * 100)}%)`,
      );
      return { ...stats, skipped: true };
    }
  }

  const o = { ...DEFAULTS, ...opts };
  const freshCeiling =
    truncationSettings.absoluteMaxChars ?? ABSOLUTE_TOOL_RESULT_MAX_CHARS;
  o.maxFreshLength = freshCeiling;
  o.maxStaleLength = Math.min(o.maxStaleLength, truncationSettings.moderateMaxChars);
  if (batchStarts.length === 0) {
    console.log(`[compactToolResults] no tool batches in context — skipped`);
    return stats;
  }

  // The "stale boundary": everything before the Nth-from-last batch start is stale.
  // keepLastBatches=3 keeps the last three tool steps full (reduces get_full_tool_result loops).
  const freshCutoffIdx =
    batchStarts.length > o.keepLastBatches
      ? batchStarts[batchStarts.length - o.keepLastBatches]
      : -1; // All batches are fresh (fewer batches than keepLastBatches)

  if (freshCutoffIdx < 0) {
    // Not enough batches to have any stale ones. Just apply fresh cap.
    for (const msg of messages) {
      if (isToolResultMessage(msg)) {
        truncateToolMessage(msg, o.maxFreshLength);
        stats.freshResultsCapped++;
      }
    }
    stats.freshBatches = batchStarts.length;
    stats.bytesAfter = approxBytes(messages);
    console.log(
      `[compactToolResults] kept ${stats.freshBatches} fresh batches, ` +
      `no stale batches (capped ${stats.freshResultsCapped} results, ` +
      `${stats.bytesBefore} → ${stats.bytesAfter} chars)`
    );
    return stats;
  }

  // Walk through messages and apply appropriate limits
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!isToolResultMessage(msg)) continue;

    // Note: errors in the FRESH batch are preserved naturally (fresh cap is generous).
    // Stale errors get the same maxStaleLength treatment as any stale result —
    // they're noise once the model has moved past them.

    if (i < freshCutoffIdx) {
      // Hit-rate logging (both arms): remember what the model sees after an
      // eligible cut, so a later recovery can be scored against it.
      const target = o.turnMetrics ? jevTrimTarget(msg) : null;
      const trackCut =
        !!target && !msg.__jevTrimmed && isJevTrimEligible(target.toolName, target.text);
      const noteCut = () => {
        if (!trackCut) return;
        const after = jevTrimTarget(msg);
        if (after) recordToolTrimCut(o.turnMetrics, target!.toolCallId, after.text);
      };
      if (o.jevTrim && o.forceStaleMaxLen === undefined && applyJevTrim(msg, o.jevTrim, o.turnMetrics)) {
        stats.staleResultsTruncated++;
        noteCut();
        continue;
      }
      // Stale: aggressive truncation (forceStaleMaxLen overrides per-tool limits)
      const staleMaxLen = o.forceStaleMaxLen ?? o.maxStaleLength;
      const shortened = truncateToolMessage(
        msg,
        staleMaxLen,
        o.forceStaleMaxLen !== undefined,
      );
      if (shortened) {
        stats.staleResultsTruncated++;
        noteCut();
      } else {
        stats.staleResultsLeftInline++;
      }
    } else {
      // Fresh: only cap pathological results
      truncateToolMessage(msg, o.maxFreshLength);
      stats.freshResultsCapped++;
    }
  }

  // Compare the final, capped representations only. No changes to the cached prefix or the actual reads.
  compactDuplicateReads(messages, freshCutoffIdx);
  stats.staleBatches = batchStarts.findIndex((idx) => idx >= freshCutoffIdx);
  if (stats.staleBatches < 0) stats.staleBatches = batchStarts.length;
  stats.freshBatches = batchStarts.length - stats.staleBatches;
  stats.bytesAfter = approxBytes(messages);

  const savedKB = Math.round((stats.bytesBefore - stats.bytesAfter) / 1024);
  console.log(
    `[compactToolResults] kept ${stats.freshBatches} fresh batches, ` +
    `compacted ${stats.staleBatches} stale ` +
    `(truncated ${stats.staleResultsTruncated} stale results, ` +
    `${stats.staleResultsLeftInline} left inline under the ${MID_TURN_INLINE_FLOOR_CHARS}-char floor, ` +
    `capped ${stats.freshResultsCapped} fresh) — ` +
    `saved ~${savedKB}KB`
  );
  return stats;
}
