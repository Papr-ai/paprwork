import { describe, expect, it } from "vitest";
import { readPlanState } from "./buildCardPlanState.js";

const store = (byChat: Record<string, string[][]>) => ({
  getActivePlansForChat: async (id: string) => (byChat[id] ?? []).map((s) => ({ steps: s.map((status) => ({ status })) })),
});

describe("build card plan state", () => {
  it("counts open steps on the chat's active plans", async () => {
    const s = store({ "workspace-chat:claude-1": [["completed", "in_progress", "pending"], ["skipped"]] });
    expect(await readPlanState("claude-1", s)).toEqual({ type: "plan-state", payload: { pendingSteps: 2, totalSteps: 4 } });
  });
  it("is null when the chat has no plan", async () => {
    expect(await readPlanState("workspace-chat:claude-2", store({}))).toBeNull();
  });
  it("never throws", async () => {
    const bad = { getActivePlansForChat: async () => { throw new Error("db"); } };
    expect(await readPlanState("claude-3", bad)).toBeNull();
  });
});
