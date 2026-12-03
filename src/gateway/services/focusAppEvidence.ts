/**
 * Apps and repos a chat WORKED IN — evidence for Jev's chat → goal choice.
 *
 * Not "app was open" (an app can sit open for days, and one app like Release Desk holds many
 * features) and not turn_app_id (it falls back to the focused app). Only tool calls that change
 * something count: edits, writes, job runs. Reads and searches are ignored.
 */
import { inferTurnTargets, toolCallText, type ToolCallLike } from "./storage/turnAttribution.js";

const WRITE_TOOLS = new Set([
  "edit_app_file",
  "edit_app_file_lines",
  "edit_file",
  "write_file",
  "create_app",
  "run_job",
  "update_job",
  "create_job",
]);

export interface WorkedIn {
  apps: string[];
  repos: string[];
}

/** Distinct app ids / repo names touched by write-type tool calls, in first-seen order. */
export function workedInFromToolCalls(rawToolCalls: Array<string | null>): { appIds: string[]; repos: string[] } {
  const appIds = new Set<string>();
  const repos = new Set<string>();
  for (const raw of rawToolCalls) {
    if (!raw) continue;
    let calls: ToolCallLike[];
    try {
      calls = JSON.parse(raw) as ToolCallLike[];
    } catch {
      continue;
    }
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (!WRITE_TOOLS.has(call.name ?? call.toolName ?? "")) continue;
      const t = inferTurnTargets([toolCallText(call)]);
      if (t.appId) appIds.add(t.appId);
      if (t.repo) repos.add(t.repo);
    }
  }
  return { appIds: [...appIds], repos: [...repos] };
}

/** One line for the Jev prompt, or "" when the chat changed nothing. */
export function workedInLine(appIds: string[], repos: string[], titleById: Map<string, string>): string {
  const apps = appIds.map((id) => titleById.get(id)).filter((t): t is string => Boolean(t));
  const parts = [apps.length ? `apps ${apps.slice(0, 4).join(", ")}` : "", repos.length ? `repos ${repos.slice(0, 3).join(", ")}` : ""];
  const line = parts.filter(Boolean).join("; ");
  return line ? `Worked in: ${line}` : "";
}
