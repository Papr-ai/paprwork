import { finishStreamProfiler, startStreamProfiler } from "../../src/core/utils/streamProfiler.js";
import { describe, expect, test, vi } from "vitest";
import { orchestrateModelStream } from "../../src/gateway/services/agent/streamOrchestrator.js";

async function* chunkStream(
  chunks: unknown[],
): AsyncGenerator<unknown, void, void> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

describe("agent stream orchestrator", () => {
  test("streams text/reasoning and returns aggregated state", async () => {
    const chunks = [
      { type: "text-delta", text: "hello " },
      { type: "reasoning-delta", text: "think " },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "bash",
        input: { command: "echo ok" },
      },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "bash",
        output: "ok",
      },
      { type: "text-delta", text: "world" },
      { type: "reasoning-end" },
      { type: "finish" },
    ];

    const iterator = orchestrateModelStream(chunkStream(chunks), "chat-1", []);
    const emittedTypes: string[] = [];
    let finalState:
      | {
          assistantText: string;
          thinkingText: string;
          toolCalls: Array<{ toolCallId: string }>;
          toolResults: Array<{ toolCallId: string }>;
        }
      | undefined;

    while (true) {
      const next = await iterator.next();
      if (next.done) {
        finalState = next.value;
        break;
      }
      emittedTypes.push(next.value.type);
    }

    expect(emittedTypes).toContain("text-delta");
    expect(emittedTypes).toContain("reasoning-delta");
    expect(emittedTypes).toContain("tool-call");
    expect(emittedTypes).toContain("tool-result");
    expect(finalState?.assistantText).toBe("hello world");
    expect(finalState?.thinkingText).toBe("think ");
    expect(finalState?.toolCalls).toHaveLength(1);
    expect(finalState?.toolResults).toHaveLength(1);
  });

  test("emits sanitized tool-error and stream error chunks", async () => {
    const chunks = [
      {
        type: "tool-error",
        toolCallId: "call-err",
        toolName: "read_file",
        error: "failed with secret sk-abc12345678901234567890",
      },
      {
        type: "error",
        error: "fatal with token sk-xyz12345678901234567890",
      },
    ];

    const iterator = orchestrateModelStream(chunkStream(chunks), "chat-2", [
      "sk-abc12345678901234567890",
      "sk-xyz12345678901234567890",
    ]);
    const emitted: Array<{ type: string; payload: unknown }> = [];

    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      emitted.push({ type: next.value.type, payload: next.value.payload });
    }

    const toolError = emitted.find((entry) => entry.type === "tool-error");
    const streamError = emitted.find((entry) => entry.type === "error");

    expect(toolError).toBeDefined();
    expect(streamError).toBeDefined();
    expect(JSON.stringify(toolError?.payload)).not.toContain(
      "sk-abc12345678901234567890",
    );
    expect(JSON.stringify(streamError?.payload)).not.toContain(
      "sk-xyz12345678901234567890",
    );
  });

  test("formats AI SDK no-output errors with Papr proxy guidance", async () => {
    const iterator = orchestrateModelStream(
      chunkStream([
        {
          type: "error",
          error: {
            name: "AI_NoOutputGeneratedError",
            message: "No output generated. Check the stream for errors.",
          },
        },
      ]),
      "chat-no-output",
      [],
    );
    const emitted: Array<{ type: string; payload: unknown }> = [];

    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      emitted.push({ type: next.value.type, payload: next.value.payload });
    }

    const streamError = emitted.find((entry) => entry.type === "error");
    expect(streamError).toBeDefined();
    const payload = streamError?.payload as { error?: string };
    expect(payload.error).toContain("empty response");
    expect(payload.error).toContain("sign in with Papr");
    expect(payload.error).not.toContain("Check the stream for errors");
  });

  test("formats Papr proxy connect timeout errors clearly", async () => {
    const connectTimeoutError = {
      name: "AI_RetryError",
      reason: "maxRetriesExceeded",
      errors: [
        {
          name: "AI_APICallError",
          cause: {
            name: "ConnectTimeoutError",
            code: "UND_ERR_CONNECT_TIMEOUT",
          },
          url: "https://memory.papr.ai/v1/ai/zai/chat/completions",
        },
      ],
      lastError: {
        name: "AI_APICallError",
        cause: {
          name: "ConnectTimeoutError",
          code: "UND_ERR_CONNECT_TIMEOUT",
        },
        url: "https://memory.papr.ai/v1/ai/zai/chat/completions",
      },
    };

    const iterator = orchestrateModelStream(
      chunkStream([{ type: "error", error: connectTimeoutError }]),
      "chat-3",
      [],
    );
    const emitted: Array<{ type: string; payload: unknown }> = [];

    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      emitted.push({ type: next.value.type, payload: next.value.payload });
    }

    const streamError = emitted.find((entry) => entry.type === "error");
    expect(streamError).toBeDefined();

    const payload = streamError?.payload as { error?: string };
    expect(payload.error).toContain("Could not connect to Papr's AI service");
    expect(payload.error).toContain("timed out after several retries");
    expect(payload.error).not.toContain("requestBodyValues");
    expect(payload.error).not.toContain("AI_RetryError");
  });
});

describe("agent stream orchestrator — caller-owned sequence on abort", () => {
  test("interrupted stream leaves live sequence in caller array (no NULL sequence)", async () => {
    // Reproduces: user stops / sends new message mid-turn. Generator is
    // aborted via iterator.return() before it can return its result, so the
    // caller must be able to read the sequence from the array it passed in.
    const chunks = [
      { type: "text-delta", text: "First narration. " },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "bash",
        input: { command: "ls" },
      },
      { type: "tool-result", toolCallId: "call-1", toolName: "bash", output: "ok" },
      { type: "text-delta", text: "Second narration after tool." },
      // Stream never reaches finish — simulates abort
    ];

    const liveSequence: Array<{ type: "text" | "tool" | "thinking"; data: any }> = [];
    const iterator = orchestrateModelStream(chunkStream(chunks), "chat-abort", [], {
      textBufferMin: 1,
      sequence: liveSequence,
    });

    // Consume until the last chunk, then abort like AgentService does when
    // the abort signal fires (generator's finally runs, no normal return).
    for await (const _ of iterator) {
      // drain
    }
    await iterator.return(undefined as never);

    const types = liveSequence.map((s) => s.type);
    expect(types).toEqual(["text", "tool", "text"]);
    expect(liveSequence[0].data).toBe("First narration.");
    expect(liveSequence[2].data).toBe("Second narration after tool.");
    expect((liveSequence[1].data as { name: string }).name).toBe("bash");
  });

  test("default (no caller array) still returns sequence on normal completion", async () => {
    const chunks = [
      { type: "text-delta", text: "only text" },
      { type: "finish" },
    ];
    const iterator = orchestrateModelStream(chunkStream(chunks), "chat-default", [], {
      textBufferMin: 1,
    });
    let result: Awaited<ReturnType<typeof iterator.next>> | undefined;
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        result = next;
        break;
      }
    }
    expect(result?.done).toBe(true);
    expect((result!.value as { sequence: unknown[] }).sequence).toEqual([
      { type: "text", data: "only text" },
    ]);
  });

  test("a tool error is recorded as that call's result, not as an interrupted call", async () => {
    const chunks = [
      { type: "tool-call", toolCallId: "call-q", toolName: "papr_db_query", input: { sql: "SELECT 1" } },
      { type: "tool-error", toolCallId: "call-q", toolName: "papr_db_query", error: "dbId or localPath is required" },
      { type: "finish" },
    ];
    const iterator = orchestrateModelStream(chunkStream(chunks), "chat-err", []);
    let finalState: { toolResults: Array<{ toolCallId: string; result: unknown }> } | undefined;
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        finalState = next.value;
        break;
      }
    }
    expect(finalState?.toolResults).toHaveLength(1);
    expect(finalState?.toolResults[0].result).toEqual({ error: "dbId or localPath is required" });
  });
});


test("opt-in profiling pairs parallel tool boundaries by ordinal without recording payloads", async () => {
  vi.stubEnv("PAPR_STREAM_PROFILE", "1");
  const chat = "timing-test";
  const profile = startStreamProfiler(chat);
  try {
    const chunks = [
      { type: "start-step" },
      { type: "reasoning-delta", text: "private" },
      { type: "text-delta", text: "more" },
      { type: "tool-call", toolCallId: "a", toolName: "lookup", input: {} },
      { type: "tool-call", toolCallId: "b", toolName: "other", input: {} },
      { type: "tool-result", toolCallId: "b", toolName: "other", output: "value" },
      { type: "tool-error", toolCallId: "a", toolName: "lookup", error: "failed" },
      { type: "finish-step" },
      { type: "start-step" },
      { type: "text-delta", text: "answer" },
      { type: "finish-step" },
      { type: "finish" },
    ];
    const it = orchestrateModelStream(chunkStream(chunks), chat, []);
    while (!(await it.next()).done) { /* drain stream */ }
    expect(profile.getGaps().map((g) => g.to)).toEqual([
      "step.1.start", "step.1.firstOutput", "step.1.tool.1.call", "step.1.tool.2.call",
      "step.1.tool.2.result", "step.1.tool.1.error", "step.1.finish",
      "step.2.start", "step.2.firstOutput", "step.2.finish",
    ]);
  } finally {
    finishStreamProfiler(chat);
    vi.unstubAllEnvs();
  }
});
