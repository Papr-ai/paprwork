/**
 * Apps and repos a chat WORKED IN — evidence for Jev's chat → goal choice.
 *
 * Not "app was open" (an app can sit open for days, and one app like Release Desk holds many
 * features) and not turn_app_id (it falls back to the focused app). Only tool calls that change
 * something count: edits, writes, app/job creation. Reads, searches and job runs are ignored
 * (a run_job call names a job, not the app it belongs to).
 */
import { inferTurnTargets } from "./storage/turnAttribution.js";

export const WRITE_TOOL_NAMES = [
  "edit_app_file",
  "edit_app_file_lines",
  "edit_file",
  "write_file",
  "create_app",
  "update_job",
  "create_job",
] as const;

/** One write-type tool call, reduced to the args that name an app or a path. */
export interface WorkedInCall {
  name: string | null;
  appId: string | null;
  path: string | null;
}

/** Distinct app ids / repo names touched by write-type calls, in first-seen order. */
export function workedInFromCalls(calls: WorkedInCall[]): { appIds: string[]; repos: string[] } {
  const names = new Set<string>(WRITE_TOOL_NAMES);
  const appIds = new Set<string>();
  const repos = new Set<string>();
  for (const call of calls) {
    if (!call.name || !names.has(call.name)) continue;
    const t = inferTurnTargets([call.appId ?? "", call.path ?? ""]);
    if (t.appId) appIds.add(t.appId);
    if (t.repo) repos.add(t.repo);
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
