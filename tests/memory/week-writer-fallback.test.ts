import { describe, it, expect, vi } from "vitest";

const calls: string[] = [];
vi.mock("../../src/gateway/services/llm/modelCall.js", () => ({
  callModel: async (i: { model?: string }) => {
    calls.push(i.model ?? "default");
    // Default (a reasoning model on Papr credits) thinks through the whole budget and says nothing.
    if (!i.model) return { text: "", provider: "openai", model: "gpt-5.6-sol" };
    return { text: JSON.stringify({ cover: { title: "Founder OS got a clear path" } }), provider: "anthropic", model: i.model };
  },
}));

describe("week writer: a reply with no JSON moves to the next model", () => {
  it("skips the empty reply and keeps the next model's copy", async () => {
    const { writeCopy } = await import("../../src/gateway/services/weekReview/writer.js");
    const f = { range: "Nov 30 – Dec 6", hours: 0, days: [], chats: 0, tasksDone: 0, briefItemsDone: 0, topChats: [], goals: [], nextTasks: [], finished: [] } as never;
    const r = await writeCopy(f);
    expect(calls).toEqual(["default", "claude-sonnet-4-6"]);
    expect(r.writer).toBe("anthropic/claude-sonnet-4-6");
    expect(r.copy.cover?.title).toBe("Founder OS got a clear path");
  });
});
