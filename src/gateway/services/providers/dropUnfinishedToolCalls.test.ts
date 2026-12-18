import { describe, it, expect } from "vitest";
import { dropUnfinishedToolCalls } from "./PiCodexStreamWithToolLoop.js";

describe("dropUnfinishedToolCalls", () => {
  it("keeps calls that ran and drops one the output cap cut off mid-write", () => {
    // Run 46bd7310: create_plan ran, a second call was cut off; replaying it with no
    // tool_result made Anthropic reject the next request and the build ended early.
    const msg = {
      content: [
        { type: "thinking", thinking: "…" },
        { type: "text", text: "Creating the plan." },
        { type: "toolCall", id: "toolu_ran", name: "create_plan", arguments: {} },
        { type: "toolCall", id: "toolu_cut", name: "create_app", arguments: {} },
      ],
    };
    expect(dropUnfinishedToolCalls(msg, [{ toolCallId: "toolu_ran" }])).toBe(1);
    expect(msg.content.map((p) => (p as { id?: string }).id ?? (p as { type: string }).type)).toEqual(["thinking", "text", "toolu_ran"]);
  });

  it("leaves a normal message alone", () => {
    const msg = { content: [{ type: "toolCall", id: "a" }, { type: "toolCall", id: "b" }] };
    expect(dropUnfinishedToolCalls(msg, [{ toolCallId: "a" }, { toolCallId: "b" }])).toBe(0);
    expect(msg.content).toHaveLength(2);
  });
});
