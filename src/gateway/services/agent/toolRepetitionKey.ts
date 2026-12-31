/**
 * Dedup key for pi-ai tool-loop detection. Uses the full serialized args so
 * incremental edit_file patches to the same path are not treated as identical
 * when only oldString/newString differ (path prefixes can exceed 100 chars).
 */
export function toolRepetitionDedupKey(
  toolName: string,
  argsJson: string,
): string {
  return `${toolName}:${argsJson}`;
}

/** One tool call and its result, flattened from AI SDK steps. */
interface FlatCall {
  key: string;
  toolName: string;
  failed: boolean;
}

/** True when a tool result reports failure (`success: false` or an `error`). */
export function isFailedToolOutput(output: unknown): boolean {
  let value = output;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return false;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as { success?: unknown; error?: unknown };
  return v.success === false || (typeof v.error === "string" && v.error.length > 0);
}

/**
 * Same failed call, back to back, at the end of the turn so far.
 *
 * Counts only an unbroken run: identical tool + args, every one failed, no
 * other call in between. A failing test re-run after an edit is not a loop;
 * the same call failing with nothing changed in between is. Found when
 * DeepSeek V4.1 Flash called `get_delegation_run` with `{}` 93 times in one
 * turn, ignoring an error that named the missing field each time. The AI SDK
 * route had only the 95-step cap to stop it.
 */
export function trailingFailedRepeat(
  steps: ReadonlyArray<{
    toolCalls?: ReadonlyArray<{ toolCallId?: string; toolName?: string; input?: unknown }>;
    toolResults?: ReadonlyArray<{ toolCallId?: string; output?: unknown }>;
    content?: ReadonlyArray<{ type?: string; toolCallId?: string }>;
  }>,
): { toolName: string; count: number } {
  const calls: FlatCall[] = [];
  for (const step of steps) {
    const outputs = new Map<string, unknown>();
    for (const r of step.toolResults ?? []) {
      if (r.toolCallId) outputs.set(r.toolCallId, r.output);
    }
    const errored = new Set<string>();
    for (const part of step.content ?? []) {
      if (part.type === "tool-error" && part.toolCallId) errored.add(part.toolCallId);
    }
    for (const c of step.toolCalls ?? []) {
      const id = c.toolCallId ?? "";
      let args: string;
      try {
        args = JSON.stringify(c.input ?? {});
      } catch {
        args = String(c.input);
      }
      calls.push({
        key: toolRepetitionDedupKey(c.toolName ?? "tool", args),
        toolName: c.toolName ?? "tool",
        failed: errored.has(id) || isFailedToolOutput(outputs.get(id)),
      });
    }
  }
  const last = calls[calls.length - 1];
  if (!last?.failed) return { toolName: last?.toolName ?? "", count: 0 };
  let count = 0;
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i].key !== last.key || !calls[i].failed) break;
    count++;
  }
  return { toolName: last.toolName, count };
}

/** Back-to-back identical failures that end the turn on the AI SDK route. */
export const MAX_IDENTICAL_FAILED_CALLS = 3;
