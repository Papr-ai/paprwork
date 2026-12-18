import { describe, expect, it } from "vitest";
import {
  MAX_IDENTICAL_FAILED_CALLS,
  toolRepetitionDedupKey,
  trailingFailedRepeat,
} from "../../src/gateway/services/agent/toolRepetitionKey.js";

describe("toolRepetitionDedupKey", () => {
  const longPath =
    "/Users/amirkabbara/Papr/orgs/YqiHlOHGqg/namespaces/8Pu0Oc6pIh/apps/c39c707f-5ce3-4ec3-a462-e0c92790d4f0/lib/events-roster.ts";

  it("treats different edit_file patches to the same path as distinct", () => {
    const a = JSON.stringify({
      path: longPath,
      oldString: "const open = t.closest",
      newString: "const edit = t.closest",
    });
    const b = JSON.stringify({
      path: longPath,
      oldString: "function fill(",
      newString: "function fillValues(",
    });

    expect(toolRepetitionDedupKey("edit_file", a)).not.toBe(
      toolRepetitionDedupKey("edit_file", b),
    );
  });

  it("treats byte-identical tool calls as the same key", () => {
    const args = JSON.stringify({ path: longPath, oldString: "x", newString: "y" });
    expect(toolRepetitionDedupKey("edit_file", args)).toBe(
      toolRepetitionDedupKey("edit_file", args),
    );
  });

  it("separates keys by tool name", () => {
    const args = JSON.stringify({ command: "echo hi" });
    expect(toolRepetitionDedupKey("bash", args)).not.toBe(
      toolRepetitionDedupKey("read_file", args),
    );
  });
});

describe("trailingFailedRepeat", () => {
  const call = (id: string, toolName: string, input: unknown) => ({ toolCallId: id, toolName, input });
  const fail = (id: string) => ({ toolCallId: id, output: { success: false, error: "Arguments did not match" } });
  const ok = (id: string) => ({ toolCallId: id, output: { success: true } });
  const step = (c: any, r: any) => ({ toolCalls: [c], toolResults: [r] });
  const bad = (id: string) => step(call(id, "run_deferred_tool", { tool_name: "get_delegation_run", arguments: {} }), fail(id));

  it("counts the DeepSeek loop: the same failing call back to back", () => {
    const r = trailingFailedRepeat([bad("1"), bad("2"), bad("3")]);
    expect(r).toEqual({ toolName: "run_deferred_tool", count: 3 });
    expect(r.count).toBeGreaterThanOrEqual(MAX_IDENTICAL_FAILED_CALLS);
  });

  it("resets when a different call runs in between (edit, then re-run the test)", () => {
    const edit = step(call("e", "edit_file", { path: "a" }), ok("e"));
    expect(trailingFailedRepeat([bad("1"), bad("2"), edit, bad("3")]).count).toBe(1);
  });

  it("does not count identical calls that succeed (polling a run)", () => {
    const poll = (id: string) => step(call(id, "get_delegation_run", { runId: "r" }), ok(id));
    expect(trailingFailedRepeat([poll("1"), poll("2"), poll("3"), poll("4")]).count).toBe(0);
  });

  it("treats a stringified error result and a tool-error part as failures", () => {
    const s1 = step(call("1", "x", {}), { toolCallId: "1", output: '{"success":false,"error":"no"}' });
    const s2 = { toolCalls: [call("2", "x", {})], toolResults: [], content: [{ type: "tool-error", toolCallId: "2" }] };
    expect(trailingFailedRepeat([s1, s2]).count).toBe(2);
  });

  it("is zero for no steps", () => {
    expect(trailingFailedRepeat([]).count).toBe(0);
  });
});
