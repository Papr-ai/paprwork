import { describe, it, expect } from "vitest";
import { waitingOn } from "../components/Chat/ComposerDock";
import type { ChatMessage } from "../stores/chatStore";

const ask = JSON.stringify({ success: true, data: { question: "Upload it?", options: ["Yes", "No"], recommended: 0 } });
const key = (status: string) =>
  JSON.stringify({ success: true, data: { type: "key_request", name: "YT_KEY", description: "d", status, suggestedPermission: "always" } });

const msg = (over: Partial<ChatMessage>): ChatMessage =>
  ({ id: "m1", role: "assistant", content: "", ...over }) as ChatMessage;

describe("ComposerDock waitingOn", () => {
  it("finds an open ask_user from the live sequence", () => {
    const w = waitingOn(msg({ sequence: [{ type: "tool", data: { name: "ask_user", output: ask } }] }));
    expect(w.ask?.question).toBe("Upload it?");
    expect(w.ask?.recommended).toBe(0);
  });

  it("finds ask_user and request_key from stored toolCalls", () => {
    const w = waitingOn(
      msg({
        toolCalls: [
          { id: "1", toolName: "ask_user", status: "success", result: ask },
          { id: "2", toolName: "request_key", status: "success", result: key("awaiting_user_input") },
        ],
      }),
    );
    expect(w.ask).not.toBeNull();
    expect(w.keys.map((k) => k.name)).toEqual(["YT_KEY"]);
  });

  it("ignores key requests that are no longer waiting", () => {
    const w = waitingOn(msg({ toolCalls: [{ id: "2", toolName: "request_key", status: "success", result: key("submitted") }] }));
    expect(w.keys).toEqual([]);
  });

  it("docks nothing when the last message is the user's reply", () => {
    const w = waitingOn(msg({ role: "user", toolCalls: [{ id: "1", toolName: "ask_user", status: "success", result: ask }] }));
    expect(w.ask).toBeNull();
    expect(w.keys).toEqual([]);
  });

  it("skips tool calls that are still running (no result yet)", () => {
    const w = waitingOn(msg({ sequence: [{ type: "tool", data: { name: "ask_user" } }] }));
    expect(w.ask).toBeNull();
  });
});
