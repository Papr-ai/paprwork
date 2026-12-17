// Called only on the prompt clone, after pressure-based compaction and all caps. Never memoize a read:
// explicit re-reads still happen, and the newest copy must remain accessible after a history cut.
import { createHash } from "node:crypto";
const names = new Set(["read_file", "read_app_file", "read_job_file"]);
type Obj = Record<string, unknown>;
function object(x: unknown): x is Obj {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function identity(name: unknown, args: unknown) {
  if (typeof name !== "string" || !names.has(name) || !object(args)) return;
  if (
    name === "read_file"
      ? typeof args.path !== "string"
      : typeof args.filename !== "string" ||
        typeof args[name === "read_app_file" ? "appId" : "jobId"] !== "string"
  )
    return;
  return (
    name +
    JSON.stringify(Object.entries(args).sort(([a], [b]) => a.localeCompare(b)))
  );
}
function complete(result: unknown): string | undefined {
  try {
    const payload: unknown =
      typeof result === "string" ? JSON.parse(result) : result;
    if (
      !object(payload) ||
      payload.success !== true ||
      payload.error ||
      payload.truncated ||
      payload.resultOffload ||
      !object(payload.data)
    )
      return;
    const d = payload.data;
    if (
      d.truncated ||
      d.snippetTruncated ||
      d.resultOffload ||
      typeof d.content !== "string" ||
      d.content.length < 1024 ||
      d.content.length > 100_000
    )
      return;
    const raw = JSON.stringify(payload);
    if (
      /chars truncated|_truncatedPreview|get_full_tool_result|\[\.\.\. omitted/i.test(
        raw,
      )
    )
      return;
    return raw;
  } catch {
    return;
  }
}

/** Retain the oldest intact copy; replace only a later duplicate in the fresh suffix.
 * Same tool, same arguments (including project and range), same successful result, same user turn.
 * No process cache. If the earlier copy is truncated or falls out of the prompt, the fresh copy wins. */
export function compactDuplicateReads(
  messages: unknown[],
  freshStart: number,
): number {
  if (freshStart < 0 || process.env.PAPR_READ_DEDUP === "0") return 0;
  const calls = new Map<string, string>(),
    seen = new Map<string, { id: string; raw: string }>();
  let n = 0,
    bytes = 0;
  let start = messages.length - 1;
  for (; start >= 0; start--) {
    const msg = messages[start];
    if (object(msg) && msg.role === "user") break;
  }
  if (start < 0) return 0;
  for (let i = start + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (
      !object(msg) ||
      !Array.isArray(msg.content) ||
      msg.isError ||
      msg.truncated
    )
      continue;
    for (const part of msg.content) {
      if (!object(part)) continue;
      if (
        msg.role === "assistant" &&
        (part.type === "tool-call" || part.type === "toolCall")
      ) {
        const id = part.toolCallId ?? part.id,
          key = identity(
            part.toolName ?? part.name,
            part.input ?? part.args ?? part.arguments,
          );
        if (key && typeof id === "string") calls.set(id, key);
        continue;
      }
      const pi =
        msg.role === "toolResult" &&
        part.type === "text" &&
        msg.content.length === 1;
      if (!pi && !(msg.role === "tool" && part.type === "tool-result"))
        continue;
      if (part.isError || part.truncated) continue;
      const id = pi ? msg.toolCallId : part.toolCallId;
      if (
        typeof id !== "string" ||
        !calls.has(id) ||
        !/^[-.:\w|]{1,200}$/.test(id)
      )
        continue;
      const output = object(part.output) ? part.output : null;
      if (output && output.type !== "json" && output.type !== "text") continue;
      const raw = complete(
        pi ? part.text : output ? output.value : part.result,
      );
      if (!raw) continue;
      if ((bytes += raw.length) > 2_000_000) return n;
      const key =
        calls.get(id) + "\0" + createHash("sha256").update(raw).digest("hex");
      const prior = seen.get(key);
      if (!prior) {
        seen.set(key, { id, raw });
        continue;
      }
      if (i < freshStart || prior.id === id || prior.raw !== raw) continue;
      const note = `Read succeeded; identical to tool call ${prior.id} above. Use that copy.`;
      if (pi) part.text = note;
      else if (output) part.output = { type: "text", value: note };
      else part.result = note;
      n++;
    }
  }
  return n;
}
