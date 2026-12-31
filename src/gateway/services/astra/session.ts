import { approve, select } from "./consent.js";
import {
  limits,
  makeBody,
  MODEL,
  userInput,
  type Native,
} from "./contracts.js";
import { measure, platformKey, respond } from "./provider.js";
import { openClip } from "./localMedia.js";

function finalText(items: any[]) {
  const messages = items.filter(
    (i) =>
      i.type === "message" &&
      i.role === "assistant" &&
      i.phase !== "commentary",
  );
  if (!messages.length) throw new Error("no final message");
  const parts = messages.flatMap((i) => i.content);
  if (parts.some((c) => c.type !== "output_text" || typeof c.text !== "string"))
    throw new Error("refusal or non-text");
  const text = parts
    .map((c) => c.text)
    .join("")
    .trim();
  if (!text || text.length > 64000)
    throw new Error("empty or excessive output");
  return text;
}
/** A single capability (clip) scoped to this call. Never let a tool select the data source. */
async function loop(
  x: Native,
  key: string,
  signal: AbortSignal,
  clip?: Awaited<ReturnType<typeof openClip>>,
) {
  const input = userInput(x),
    seen = new Set<string>(),
    steps: ReturnType<typeof measure>[] = [];
  const coverage: { frames: number[]; audioStart?: number }[] = [];
  let bytes = 0;
  for (let step = 0; step < limits(x).turns; step++) {
    signal.throwIfAborted();
    const result = await respond(key, signal, makeBody(x, input));
    steps.push(measure(result.usage));
    const output: any[] = result.output;
    const calls = output.filter(
      (i) => i.type === "video_metadata_call" || i.type === "video_read_call",
    );
    if (
      output.some(
        (i) =>
          ![
            "video_metadata_call",
            "video_read_call",
            "message",
            "reasoning",
            "reasoning_deadline",
            "current_time_reminder",
            "clock_call",
            "clock_call_output",
          ].includes(i.type),
      )
    )
      throw new Error("unexpected tool");
    if (!calls.length) {
      const text = finalText(output);
      if (clip && !coverage.some((s) => s.frames.length))
        throw new Error("no video samples read");
      if (x.schema) {
        const value = JSON.parse(text);
        if (!value || Array.isArray(value) || typeof value !== "object")
          throw new Error("schema");
      }
      const sum = (
        k:
          | "inputTokens"
          | "outputTokens"
          | "cacheReadTokens"
          | "cacheWriteTokens"
          | "costUsd",
      ) => steps.reduce((n, s) => n + s[k], 0);
      return {
        text,
        model: MODEL,
        provider: "openai",
        route: "api-key",
        authType: "apiKey",
        protocol: 2,
        level: x.level,
        retries: [],
        coverage,
        steps,
        usage: {
          inputTokens: sum("inputTokens"),
          outputTokens: sum("outputTokens"),
          cacheReadTokens: sum("cacheReadTokens"),
          cacheWriteTokens: sum("cacheWriteTokens"),
        },
        costUsd: sum("costUsd"),
      };
    }
    if (!clip || step + 1 === limits(x).turns || seen.size + calls.length > 8)
      throw new Error("read limit");
    // Keep encrypted reasoning, timing, phase and compression, then results in original call order.
    input.push(...output);
    for (const call of calls) {
      const { type, call_id, video_id, execution, status } = call;
      if (
        typeof call_id !== "string" ||
        !call_id ||
        call_id.length > 64 ||
        seen.has(call_id) ||
        video_id !== "clip" ||
        execution !== "client" ||
        (status && status !== "completed")
      )
        throw new Error("unbound call");
      seen.add(call_id);
      if (type === "video_metadata_call") {
        input.push({
          type: "video_metadata_call_output",
          call_id,
          execution,
          output: clip.metadata,
        });
        continue;
      }
      let content: unknown =
        "Unavailable. Request a shorter range, fewer frames or smaller dimensions.";
      try {
        const sample = await clip.read(call);
        if (x.guidedPlate && sample.audio) throw Error("frames only");
        const size = Buffer.byteLength(JSON.stringify(sample));
        if (
          bytes + size <= 12 * 1048576 &&
          (sample.frames?.length || sample.audio)
        ) {
          content = sample;
          bytes += size;
          coverage.push({
            frames: sample.frames?.map((f) => f.timestamp_seconds) ?? [],
            audioStart: sample.audio?.start_seconds,
          });
        }
      } catch {
        signal.throwIfAborted();
      }
      input.push({
        type: "video_read_call_output",
        call_id,
        execution,
        status: "completed",
        output: content,
      });
    }
  }
  throw new Error("response limit");
}
let active = false;
export async function native(
  spec: Native,
  signal: AbortSignal,
  pick?: "video" | "audio" | "image",
) {
  if (active) throw new Error("busy");
  active = true;
  try {
    const key = await platformKey();
    const x = pick ? { ...spec, [pick]: await select(pick, signal) } : spec;
    await approve(x, signal);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(600000)]);
    const clip = x.video ? await openClip(x.video, deadline) : undefined;
    try {
      return await loop(x, key, deadline, clip);
    } finally {
      await clip?.close();
    }
  } finally {
    active = false;
  }
}
