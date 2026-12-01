/**
 * Workspace tools: which workspace this AI connection works in, and switching it.
 *
 *   GET  {memory}/v1/cloud/mcp/workspaces   Bearer <AI app token> + X-Papr-Service-Key
 *   POST {memory}/v1/cloud/mcp/workspace    { workspace } | { reset: true }
 *
 * Shared across AI connectors: switching here moves every AI app signed in to the Papr connector with
 * this Papr login (Claude, ChatGPT, other MCP clients). The desktop app, papr.ai and Pen by text keep
 * their workspace. Per-connection isolation is planned (memory-dev-docs internal/planning). Memory mints a new session on switch, so
 * the host drops its cached caller for this token and the next request picks up the new tenant.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";

export interface WorkspaceInfo {
  workspaceId: string;
  organizationId: string;
  namespaceId: string;
  name: string;
  accountDefault: boolean;
  active: boolean;
}

export interface WorkspaceList {
  workspaces: WorkspaceInfo[];
  activeWorkspaceId: string | null;
  chosenForConnection: boolean;
}

export interface WorkspaceApi {
  list(): Promise<WorkspaceList>;
  /** Name or id; null = back to the account's default workspace. */
  switchTo(workspace: string | null): Promise<{ workspaceId?: string | null; organizationId?: string; namespaceId?: string }>;
}

export class WorkspaceError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
  }
}

export function memoryWorkspaceApi(
  memoryBaseUrl: string,
  serviceKey: string,
  token: string,
  onSwitched: () => void,
  fetchImpl: typeof fetch = fetch,
): WorkspaceApi {
  const base = `${memoryBaseUrl.replace(/\/$/, "")}/v1/cloud/mcp`;
  const call = async (method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "x-papr-service-key": serviceKey, accept: "application/json", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new WorkspaceError("Papr is unreachable right now. Try again in a moment.");
    }
    const parsed = (await res.json().catch(() => null)) as { detail?: { message?: string } } | null;
    if (res.status === 401) throw new WorkspaceError("Your Papr sign-in expired. Reconnect Papr and try again.", 401);
    if (!res.ok) throw new WorkspaceError(parsed?.detail?.message ?? `Papr returned HTTP ${res.status}.`, res.status);
    return parsed;
  };
  return {
    list: async () => (await call("GET", "/workspaces")) as WorkspaceList,
    switchTo: async (workspace) => {
      const out = (await call("POST", "/workspace", workspace ? { workspace } : { reset: true })) as {
        workspaceId?: string | null;
        organizationId?: string;
        namespaceId?: string;
      };
      onSwitched();
      return out;
    },
  };
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (e: unknown) => ({ isError: true, ...text(e instanceof Error ? e.message : "Something went wrong.") });

export function workspaceListText(l: WorkspaceList): string {
  if (!l.workspaces.length) return "No workspaces yet. Papr makes one the first time you save something.";
  const lines = l.workspaces.map((w) => `- ${w.name}${w.active ? " (this chat uses it)" : ""}${w.accountDefault ? " [account default]" : ""}`);
  const how = l.workspaces.length > 1 ? "\nSay \"switch to <name>\" to change the workspace for this connection." : "";
  return `Your Papr workspaces:\n${lines.join("\n")}${how}`;
}

export function registerWorkspaceTools(server: McpServer, api: WorkspaceApi): void {
  server.registerTool(
    "papr_list_workspaces",
    {
      title: "List Papr workspaces",
      description:
        "The user's Papr workspaces and which one this connection uses. Use when the user asks which workspace they're in, or before switching.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const l = await api.list();
        return { ...text(workspaceListText(l)), structuredContent: { ...l } };
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "papr_switch_workspace",
    {
      title: "Switch Papr workspace",
      description:
        "Switch which Papr workspace your AI connectors work in (memories, apps, data). This applies to every AI app connected with this Papr login (Claude, ChatGPT, other connectors); the Papr desktop app, papr.ai and Pen by text keep theirs. Pass a workspace name or id, or default: true to go back to the account's default.",
      inputSchema: z.object({
        workspace: z.string().min(1).max(200).optional().describe("Workspace name or id, as shown by papr_list_workspaces"),
        default: z.boolean().optional().describe("true: go back to the account's default workspace"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      if (!args.workspace && !args.default) return fail(new Error("Say which workspace, or default: true."));
      try {
        const out = await api.switchTo(args.default ? null : (args.workspace ?? null));
        const l = await api.list().catch(() => null);
        const name = l?.workspaces.find((w) => w.workspaceId === out.workspaceId)?.name ?? args.workspace ?? "your default workspace";
        return {
          ...text(`Switched to ${name} for AI apps connected with this Papr login (Claude, ChatGPT and other connectors). The Papr app and Pen by text keep their own workspace.`),
          structuredContent: { workspaceId: out.workspaceId ?? null, organizationId: out.organizationId ?? null, namespaceId: out.namespaceId ?? null, name },
        };
      } catch (e) {
        return fail(e);
      }
    },
  );
}
