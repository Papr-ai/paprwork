import { describe, expect, it } from "vitest";
import { modelMessageSchema, type ModelMessage } from "ai";
import { z } from "zod";
import { fillMissingToolResults, TOOL_DID_NOT_RUN } from "./wrapUpContinuation.js";

const call = (id: string): ModelMessage => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: "t", input: {} }],
});
const result = (id: string, value: unknown): ModelMessage => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId: id, toolName: "t", output: { type: "json", value: value as never } }],
});
const valid = (m: ModelMessage[]) => z.array(modelMessageSchema).safeParse(m).success;

describe("fillMissingToolResults", () => {
  it("makes live tool results pass the ModelMessage[] check a continuation runs", () => {
    const when = new Date("2026-12-05T00:00:00.000Z");
    const messages = [
      { role: "user", content: "hi" } as ModelMessage,
      call("c1"),
      result("c1", { at: when, n: NaN, fn: () => 1, nested: [{ d: when }] }),
    ];
    expect(valid(messages)).toBe(false);

    const out = fillMissingToolResults(messages);
    expect(valid(out)).toBe(true);
    const part = (out[2] as { content: Array<{ output: { value: unknown } }> }).content[0];
    expect(part.output.value).toEqual({ at: when.toISOString(), n: null, nested: [{ d: when.toISOString() }] });
  });

  it("leaves plain results untouched and still fills a missing one", () => {
    const messages = [call("c1"), result("c1", { ok: true }), call("c2")];
    const out = fillMissingToolResults(messages);
    expect(out[1]).toEqual(messages[1]);
    expect(out).toHaveLength(4);
    expect(JSON.stringify(out[3])).toContain(TOOL_DID_NOT_RUN.slice(0, 30));
    expect(valid(out)).toBe(true);
  });
});
