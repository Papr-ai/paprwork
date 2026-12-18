/** #1670: paprwork_tool_called is sent for failures only (successes live on agent_turn_completed). */
import { describe, expect, it } from "vitest";
import { isToolFailure, toolCalledEvent } from "./toolCallTelemetry.js";

describe("toolCalledEvent", () => {
  it("successful results send nothing", () => {
    for (const r of [{ ok: true }, { success: true, data: 1 }, "plain text", 42, null, undefined, []]) {
      expect(toolCalledEvent("bash", r)).toBeNull();
    }
  });

  it("error results send one failure event with safe failure detail", () => {
    const ev = toolCalledEvent(
      "bash",
      { error: "zsh: command not found: foo", exitCode: 127 },
      { chat_id: "c1", result_size: 30 },
    );
    expect(ev).toMatchObject({ tool_name: "bash", success: false, chat_id: "c1", result_size: 30 });
    expect(JSON.stringify(ev)).not.toContain("command not found: foo"); // no raw stderr
  });

  it("success:false counts as a failure", () => {
    expect(isToolFailure({ success: false, message: "nope" })).toBe(true);
    expect(toolCalledEvent("web_search", { success: false })).toMatchObject({
      tool_name: "web_search",
      success: false,
    });
  });
});
