/**
 * Build card: how many steps are still open on Pen's plan, read from the plan store at the end of
 * each turn. Memory (services/agent_runs) uses it to decide whether a build stopped mid-way and
 * should get another turn in the same chat. The plan store is the truth: a step cut off by the
 * output limit can leave its update_plan call half-written, so counting tool-call args undercounts.
 */
type PlanStore = { getActivePlansForChat(chatId: string): Promise<Array<{ steps: Array<{ status: string }> }>> };

/** Session ids are `workspace-chat:<chatId>`; plans may be stored under either form. */
function chatIds(chatId: string): string[] {
  const bare = chatId.replace(/^workspace-chat:/, "");
  return [...new Set([chatId, bare, `workspace-chat:${bare}`])];
}

export async function readPlanState(
  chatId: string,
  plans?: PlanStore,
): Promise<{ type: "plan-state"; payload: { pendingSteps: number; totalSteps: number } } | null> {
  try {
    plans ??= (await import("../PlanService.js")).getPlanService();
    for (const id of chatIds(chatId)) {
      const active = await plans.getActivePlansForChat(id);
      if (!active.length) continue;
      const steps = active.flatMap((p) => p.steps);
      const pendingSteps = steps.filter((s) => s.status !== "completed" && s.status !== "skipped").length;
      return { type: "plan-state", payload: { pendingSteps, totalSteps: steps.length } };
    }
  } catch (error) {
    console.warn("[CloudAgentGateway] plan state read failed:", (error as Error).message);
  }
  return null;
}
