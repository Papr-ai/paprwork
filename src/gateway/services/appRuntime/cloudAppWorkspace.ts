/**
 * apps.papr.ai: which workspace and team this browser works in, and switching it.
 *
 * Memory owns the choice (GET/POST /v1/cloud/account/workspace[s], Papr-ai/memory#913): it lives
 * on the browser's session, so switching here leaves the desktop, Pen by text and Claude where
 * they are. A switch returns a NEW session bound to the chosen workspace; the caller swaps the
 * cookie and reloads. Until memory has the route, Team falls back to the account's selected
 * workspace (no switching).
 */
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { runtimeFetch } from "./memoryRuntimeClient.js";

type Row = Record<string, unknown>;

export interface WebWorkspace {
  workspaceId: string; organizationId: string; namespaceId: string; name: string; accountDefault: boolean; active: boolean;
}
export interface WebTeam { id: string; name: string; environmentType?: string }
export interface WebWorkspaces { workspaces: WebWorkspace[]; active: WebWorkspace | null; namespaces: WebTeam[] }
export interface SwitchedSession {
  sessionToken: string; workspaceId: string; organizationId: string; namespaceId: string; name: string;
}

export class WorkspaceSwitchError extends Error {
  constructor(message: string, public code = "error") { super(message); }
}

const s = (v: unknown) => (typeof v === "string" ? v : "");

async function call(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; json: Row }> {
  const res = await runtimeFetch(`${getMemoryServerBaseUrl()}/v1/cloud/account${path}`, {
    method: init.method ?? "GET",
    headers: { "X-Session-Token": token, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }, 20_000);
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Row };
}

function toWorkspace(w: Row | null | undefined): WebWorkspace | null {
  if (!w || !s(w.workspace_id)) return null;
  return { workspaceId: s(w.workspace_id), organizationId: s(w.organization_id), namespaceId: s(w.namespace_id),
    name: s(w.name) || "Workspace", accountDefault: w.account_default === true, active: w.active === true };
}

/** The browser's workspaces, or null when memory doesn't have the route yet (caller falls back). */
export async function listWebWorkspaces(token: string): Promise<WebWorkspaces | null> {
  const { status, json } = await call(token, "/workspaces");
  if (status === 404 || status === 405) return null;
  if (status === 401) throw new WorkspaceSwitchError("Sign in to Papr again.", "unauthorized");
  if (status >= 400) throw new WorkspaceSwitchError("Couldn't load your workspaces. Try again.");
  return {
    workspaces: ((json.workspaces as Row[]) ?? []).map(toWorkspace).filter((w): w is WebWorkspace => !!w),
    active: toWorkspace(json.active as Row),
    namespaces: ((json.namespaces as Row[]) ?? []).map((n) => ({ id: s(n.id), name: s(n.name) || "Team",
      ...(n.environmentType ? { environmentType: s(n.environmentType) } : {}) })),
  };
}

/**
 * Switch this browser to a workspace (by id) and optionally a team in it. With only a team, the
 * workspace is the one owning that organization, else the current one. endCurrent: log out the
 * session that asked (only for sessions this site minted — never the desktop's own).
 */
export async function switchWebWorkspace(
  token: string,
  target: { workspaceId?: string; organizationId?: string; namespaceId?: string },
  endCurrent = false,
): Promise<SwitchedSession> {
  let workspace = s(target.workspaceId).trim();
  if (!workspace) {
    const list = await listWebWorkspaces(token);
    if (!list) throw new WorkspaceSwitchError("Switching isn't available yet. Use Papr Work on your computer.", "unavailable");
    const hit = list.workspaces.find((w) => target.organizationId && w.organizationId === target.organizationId) ?? list.active;
    if (!hit) throw new WorkspaceSwitchError("No workspace found for your Papr account.", "workspace_not_found");
    workspace = hit.workspaceId;
  }
  const { status, json } = await call(token, "/workspace", { method: "POST",
    body: { workspace, ...(target.namespaceId ? { namespaceId: target.namespaceId } : {}), endCurrent } });
  if (status === 404 && !(json.detail && typeof json.detail === "object")) {
    throw new WorkspaceSwitchError("Switching isn't available yet. Use Papr Work on your computer.", "unavailable");
  }
  if (status >= 400) {
    const d = (json.detail ?? {}) as Row;
    throw new WorkspaceSwitchError(s(d.message) || "Couldn't switch workspace. Try again.", s(d.code) || "error");
  }
  if (!s(json.sessionToken)) throw new WorkspaceSwitchError("Couldn't switch workspace. Try again.");
  return { sessionToken: s(json.sessionToken), workspaceId: s(json.workspaceId), organizationId: s(json.organizationId),
    namespaceId: s(json.namespaceId), name: s(json.name) };
}
