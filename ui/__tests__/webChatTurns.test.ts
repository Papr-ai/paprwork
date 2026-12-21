import { describe, expect, it } from "vitest";
import { applyEvent, turnMessages } from "../web/chat/turnMessages";

describe("web chat turns → desktop messages", () => {
  it("a finished turn is your message + Pen's, with the tool steps in order", () => {
    const [you, pen] = turnMessages({
      runId: "r1", ask: "What apps do I have?", status: "done", message: "You have 3 apps.",
      sequence: [{ type: "text", data: "Checking." }, { type: "tool", data: { id: "t1", name: "list_apps", status: "success" } }, { type: "text", data: "You have 3 apps." }],
    });
    expect(you).toMatchObject({ role: "user", content: "What apps do I have?" });
    expect(pen).toMatchObject({ role: "assistant", content: "You have 3 apps.", isStreaming: false });
    expect(pen.sequence?.map((i) => i.type)).toEqual(["text", "tool", "text"]);
  });

  it("a running turn streams; an old turn with no steps still shows its reply", () => {
    expect(turnMessages({ runId: "r", ask: "hi", status: "running" })[1].isStreaming).toBe(true);
    expect(turnMessages({ runId: "r", ask: "hi", status: "done", message: "Hello" })[1].sequence).toEqual([{ type: "text", data: "Hello" }]);
  });

  it("a failed turn says so", () => {
    const pen = turnMessages({ runId: "r", ask: "x", status: "failed", error: "Out of credits" })[1];
    expect(pen.content).toBe("Out of credits");
  });

  it("live events append text and update a tool step in place", () => {
    let seq = applyEvent([], { type: "text", text: "On " });
    seq = applyEvent(seq, { type: "text", text: "it" });
    seq = applyEvent(seq, { type: "tool", tool: { id: "c1", name: "create_app", status: "calling" } });
    seq = applyEvent(seq, { type: "tool", tool: { id: "c1", name: "create_app", status: "success" } });
    expect(seq).toEqual([{ type: "text", data: "On it" }, { type: "tool", data: { id: "c1", name: "create_app", status: "success" } }]);
  });

  it("thinking streams into one item at the top; hand-offs ride on Pen's message", () => {
    let seq = applyEvent([{ type: "text", data: "Hi" }], { type: "thinking", text: "Let me " });
    seq = applyEvent(seq, { type: "thinking", text: "see." });
    expect(seq).toEqual([{ type: "thinking", data: "Let me see." }, { type: "text", data: "Hi" }]);
    const pen = turnMessages({ runId: "r", ask: "build", status: "done", message: "On it.", handoffs: ["f".repeat(32)] })[1];
    expect((pen as { webHandoffs?: string[] }).webHandoffs).toEqual(["f".repeat(32)]);
  });
});
