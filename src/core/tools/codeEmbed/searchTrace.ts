import { getCurrentTurnMetrics } from "../context.js";
import type { Scope } from "./grepRoute.js";

export type Pending = "warming" | "timeout" | "unavailable";
export interface Decision {
  tool: "grep" | "rg" | "git grep" | "bash" | "files";
  route: Scope | "skip" | "file-search";
  outcome:
    | Pending
    | "attempted"
    | "unsupported"
    | "explicit"
    | "count"
    | "exact"
    | "filtered"
    | "empty"
    | "consent"
    | "shown"
    | "error"
    | "disabled"
    | "blocked";
  ms: number;
  candidates: number;
  shown: number;
  jev: boolean;
  graph: boolean;
  mappings: number;
}
// IDs are used only to join with the final tool list in RAM. The persisted
// representation contains only enums, flags, counts and zero-based positions.
const turns = new WeakMap<
  object,
  { entries: { id?: string; d: Decision }[]; dropped: number }
>();
export function startDecision(
  tool: Decision["tool"],
  route: Decision["route"],
  id?: string,
) {
  const d: Decision = {
    tool,
    route,
    outcome: "attempted",
    ms: 0,
    candidates: 0,
    shown: 0,
    jev: false,
    graph: false,
    mappings: 0,
  };
  const start = Date.now(),
    metrics = getCurrentTurnMetrics();
  if (metrics && process.env.PAPR_SEARCH_TRACE !== "0") {
    const bucket = turns.get(metrics) ?? { entries: [], dropped: 0 };
    if (bucket.entries.length < 64) bucket.entries.push({ id, d });
    else bucket.dropped++;
    turns.set(metrics, bucket);
  }
  return {
    d,
    finish(outcome: Decision["outcome"]) {
      d.outcome = outcome;
      d.ms = Math.max(0, Date.now() - start);
    },
  };
}
export type SearchTrace = ReturnType<typeof startDecision>;
export function describeDecisions(
  metrics: object,
  calls: ReadonlyArray<{ toolCallId?: string }>,
): string | null {
  const b = turns.get(metrics);
  if (!b) return null;
  const ids = new Map(calls.map((c, i) => [c.toolCallId, i]));
  return JSON.stringify({
    v: 1,
    dropped: b.dropped,
    events: b.entries.map(({ id, d }) => ({
      ...d,
      call: id ? (ids.get(id) ?? null) : null,
    })),
  });
}
