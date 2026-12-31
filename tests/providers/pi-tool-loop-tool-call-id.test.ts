import { describe, expect, it } from "vitest";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { executeToolCall } from "../../src/gateway/services/providers/PiCodexStreamWithToolLoop.js";
import {
  getUserMessageForTools,
  getAssistantMessageIdForTools,
  runWithToolContext,
  toolCallIdFromExecuteContext,
} from "../../src/core/tools/context.js";

// The Pi tool loop (Claude/Codex via pi-ai) runs tools itself. Search tools tag
// their QueryLog searchId by tool call id, so the id must reach the tool here
// exactly as it does on the AI SDK loop.
describe("Pi tool loop passes the tool call id to tools", () => {
  it("a Mastra tool sees ctx.agent.toolCallId", async () => {
    let seen: string | undefined;
    const probe = createTool({
      id: "probe",
      description: "probe",
      inputSchema: z.object({ q: z.string() }),
      execute: async (_input, ctx) => {
        seen = toolCallIdFromExecuteContext(ctx);
        return { ok: true };
      },
    });
    const out = await executeToolCall(
      { toolCallId: "toolu_abc", toolName: "probe", args: { q: "x" } } as never,
      { probe } as never,
      [],
      { chatId: "chat-1" },
    );
    expect(out.toolCallId).toBe("toolu_abc");
    expect(seen).toBe("toolu_abc");
  });
});

it("keeps each search request with its own call; never falls back to an outer chat", async () => {
  const seen = new Map<string, (string | undefined)[]>();
  const probe = createTool({
    id: "probe",
    description: "probe",
    inputSchema: z.object({ q: z.string() }),
    execute: async (_input, ctx) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      seen.set(toolCallIdFromExecuteContext(ctx)!, [
        getUserMessageForTools(),
        getAssistantMessageIdForTools(),
      ]);
      return { ok: true };
    },
  });
  const run = (id: string, userMessage?: string) =>
    executeToolCall(
      { toolCallId: id, toolName: "probe", args: { q: "score" } } as never,
      { probe } as never,
      ["synthetic-secret"],
      { chatId: id, userMessage, assistantMessageId: `row-${id}` },
    );
  await runWithToolContext(
    "outer",
    () =>
      Promise.all([
        run("one", "sort the cards"),
        run("two", "skip synthetic-secret rows"),
        run("three"),
      ]),
    { userMessage: "outer context" },
  );
  expect(seen.get("one")).toEqual(["sort the cards", "row-one"]);
  expect(seen.get("two")).toEqual(["skip *** rows", "row-two"]);
  expect(seen.get("three")).toEqual([undefined, "row-three"]);
});
