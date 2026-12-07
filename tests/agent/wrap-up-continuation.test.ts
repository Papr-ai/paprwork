import { describe, expect, test } from "vitest";
import {
  applyForcedTextOnlyWrapUpStep,
  fillMissingToolResults,
  mergeWrapUpTextIntoState,
  shouldRequestWrapUpSummary,
  WRAP_UP_AFTER_TOOLS_NO_TEXT,
} from "../../src/gateway/services/agent/wrapUpContinuation.js";

describe("fillMissingToolResults", () => {
  const call = (toolCallId: string, toolName: string) => ({
    type: "tool-call" as const,
    toolCallId,
    toolName,
    input: {},
  });
  const result = (toolCallId: string, toolName: string) => ({
    type: "tool-result" as const,
    toolCallId,
    toolName,
    output: { type: "text" as const, value: "ok" },
  });

  test("adds a result for a tool call nothing executed, and the SDK accepts the thread", async () => {
    const { convertToLanguageModelPrompt, standardizePrompt } = (await import("ai/internal")) as any;
    const messages = [
      { role: "user" as const, content: "research this" },
      {
        role: "assistant" as const,
        content: [call("a", "read_file"), call("b", "google_search"), call("c", "google_search")],
      },
      { role: "tool" as const, content: [result("a", "read_file")] },
    ];
    const filled = fillMissingToolResults(messages);
    const added = filled[3];
    expect(added.role).toBe("tool");
    expect((added.content as Array<{ toolCallId: string }>).map((p) => p.toolCallId)).toEqual(["b", "c"]);

    if (convertToLanguageModelPrompt && standardizePrompt) {
      const send = async (m: unknown[]) =>
        convertToLanguageModelPrompt({
          prompt: await standardizePrompt({ messages: [...m, { role: "user", content: "continue" }] }),
          supportedUrls: {},
          download: undefined,
        });
      await expect(send(messages)).rejects.toThrow(/Tool results are missing/);
      await expect(send(filled)).resolves.toBeDefined();
    }
  });

  test("leaves complete threads and provider-executed calls alone", () => {
    const messages = [
      { role: "user" as const, content: "hi" },
      {
        role: "assistant" as const,
        content: [call("a", "bash"), { ...call("p", "web_search"), providerExecuted: true }],
      },
      { role: "tool" as const, content: [result("a", "bash")] },
      { role: "assistant" as const, content: "done" },
    ];
    expect(fillMissingToolResults(messages)).toEqual(messages);
  });
});

describe("wrapUpContinuation", () => {
  test("shouldRequestWrapUpSummary when stream done and sequence ends on tools only", () => {
    expect(
      shouldRequestWrapUpSummary({
        sequence: [
          { type: "text", data: "Starting work" },
          { type: "tool", data: { name: "edit_app_file" } },
        ],
        toolCallCount: 1,
        aborted: false,
        isWrapUpContinuation: false,
      }),
    ).toBe(true);
  });

  test("shouldRequestWrapUpSummary after multi-batch turn when stream ends on tools", () => {
    expect(
      shouldRequestWrapUpSummary({
        sequence: [
          { type: "text", data: "Reading files first" },
          { type: "tool", data: { name: "read_app_file" } },
          { type: "text", data: "Migration applied. Updating store next." },
          { type: "tool", data: { name: "edit_app_file" } },
        ],
        toolCallCount: 2,
        aborted: false,
        isWrapUpContinuation: false,
      }),
    ).toBe(true);
  });

  test("applyForcedTextOnlyWrapUpStep clears tools", () => {
    const context = {
      messages: [] as unknown[],
      tools: [{ name: "bash" }],
    };
    applyForcedTextOnlyWrapUpStep(context, WRAP_UP_AFTER_TOOLS_NO_TEXT);
    expect(context.tools).toEqual([]);
    expect(context.messages).toHaveLength(1);
  });

  test("shouldRequestWrapUpSummary false when trailing text exists", () => {
    expect(
      shouldRequestWrapUpSummary({
        sequence: [
          { type: "tool", data: { name: "edit_app_file" } },
          { type: "text", data: "All done — here is the summary." },
        ],
        toolCallCount: 1,
        aborted: false,
        isWrapUpContinuation: false,
      }),
    ).toBe(false);
  });

  test("shouldRequestWrapUpSummary false when interrupted tools remain", () => {
    expect(
      shouldRequestWrapUpSummary({
        sequence: [
          { type: "tool", data: { name: "edit_app_file", status: "success" } },
          { type: "tool", data: { name: "edit_app_file", status: "interrupted" } },
        ],
        toolCallCount: 2,
        aborted: false,
        isWrapUpContinuation: false,
      }),
    ).toBe(false);
  });

  test("mergeWrapUpTextIntoState appends final text segment", () => {
    const merged = mergeWrapUpTextIntoState(
      {
        assistantText: "Mid-turn narration",
        thinkingText: "",
        toolCalls: [],
        toolResults: [],
        sequence: [
          { type: "text", data: "Mid-turn narration" },
          { type: "tool", data: { name: "bash" } },
        ],
      },
      "Final summary for the user.",
    );

    expect(merged.assistantText).toContain("Final summary for the user.");
    expect(merged.sequence.at(-1)).toEqual({
      type: "text",
      data: "Final summary for the user.",
    });
  });
});
