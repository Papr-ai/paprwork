/**
 * Build card: how many steps are still open on Pen's plan, read from the plan store at the end of
 * each turn. Memory (services/agent_runs) uses it to decide whether a build stopped mid-way and
 * should get another turn in the same chat. The plan store is the truth: a step cut off by the
 * output limit can leave its update_plan call half-written, so counting tool-call args undercounts.
 */
type StoredPlan = { status?: string; steps: Array<{ status: string }> };
type PlanStore = {
  getActivePlansForChat(chatId: string): Promise<StoredPlan[]>;
  /** Newest first. update_plan marks a plan "completed" when its last step is done, so a finished
   *  build has no active plan: without this the turn sent no plan-state and memory never heard "0 left". */
  getPlansForChat?(chatId: string): Promise<StoredPlan[]>;
};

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
      let active = await plans.getActivePlansForChat(id);
      if (!active.length) {
        const latest = (await plans.getPlansForChat?.(id))?.[0];
        if (!latest || latest.status === "cancelled") continue;
        active = [latest];
      }
      const steps = active.flatMap((p) => p.steps);
      const pendingSteps = steps.filter((s) => s.status !== "completed" && s.status !== "skipped").length;
      return { type: "plan-state", payload: { pendingSteps, totalSteps: steps.length } };
    }
  } catch (error) {
    console.warn("[CloudAgentGateway] plan state read failed:", (error as Error).message);
  }
  return null;
}
