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

import { webNotice } from "../web/chat/webNotice";
import { describeProviderNotice } from "../utils/providerErrorPresentation";

describe("web chat status chip = the desktop chip", () => {
  const credit = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
  it("same kind, headline and tone as desktop; Pen's sentence; provider's words behind Details", () => {
    const pen = "Papr's Claude account has no credits left. Switch to a GPT model for now. This is on Papr's side, not your plan.";
    const n = webNotice(pen, { provider: "anthropic", canRetry: true, kind: "credits", detail: credit });
    const desktop = describeProviderNotice({ message: credit, provider: "anthropic" });
    expect(n.kind).toBe(desktop.kind);
    expect(n.headline).toBe(desktop.headline);
    expect(n.tone).toBe(desktop.tone);
    expect(n.guidance).toBe(pen);
    expect(n.detail).toBe(credit);
    expect(n.action).toBe("none"); // retrying or Settings can't fix Papr's account
  });
  it("the server's kind wins when the provider's words are unreadable (seen on dev)", () => {
    const n = webNotice("Papr's Claude account has no credits left. Switch to a GPT model for now.", { provider: "anthropic", canRetry: true, kind: "credits", detail: '{"type":"error' });
    expect(n.headline).toBe("Out of credits");
    expect(n.tone).toBe("error");
    expect(n.action).toBe("none");
    expect(n.detail).toBe('{"type":"error');
  });
  it("every server kind maps to the desktop headline for that kind", () => {
    for (const k of ["usage-limit", "credits", "auth", "rate-limit", "provider-busy", "empty-response", "context-length", "interrupted"]) {
      expect(webNotice("x", { provider: "anthropic", canRetry: true, kind: k, detail: "" }).headline).not.toBe("Something went wrong");
    }
  });
  it("busy keeps Try again, like desktop's Resume", () => {
    const n = webNotice("Claude's servers are overloaded. Try again in a moment.", { provider: "anthropic", canRetry: true, kind: "provider-busy", detail: "Overloaded" });
    expect(n.headline).toBe("Claude is busy");
    expect(n.action).toBe("resume");
    expect(n.actionLabel).toBe("Try again");
  });
  it("unknown is desktop's Something went wrong, with the provider's words", () => {
    const n = webNotice("Claude couldn't finish this turn.", { provider: "anthropic", canRetry: true, kind: "unknown", detail: "tools.0: bad schema" });
    expect(n.headline).toBe("Something went wrong");
    expect(n.detail).toBe("tools.0: bad schema");
  });
  it("premium gate sends them to billing", () => {
    const n = webNotice("That model needs a paid plan with pay as you go. Pick a smaller model.", { canRetry: true });
    expect(n.action).toBe("settings");
    expect(n.tone).toBe("error");
  });
  it("no retry while a turn is running", () => {
    expect(webNotice("Too many requests right now. Try again in a moment.", { canRetry: false }).action).toBe("none");
  });
  it("an old run with no kind is still classified like desktop", () => {
    expect(webNotice("Something odd", { canRetry: true }).headline).toBe("Something went wrong");
  });
});
