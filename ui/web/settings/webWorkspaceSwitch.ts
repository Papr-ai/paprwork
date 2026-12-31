/**
 * apps.papr.ai Settings: web stand-ins for the desktop's workspace-switch helpers
 * (ui/lib/workspaceSwitchReload.ts, ui/lib/workspaceSwitchStreaming.ts). The desktop flushes tabs
 * and waits for its gateway; the web has no tabs or local agents, so the switch is one request
 * (POST /settings-api/workspace, which moves the session cookie) and then a page reload.
 * Swapped in at build time (scripts/build-settings-web.mjs).
 */
export interface ReloadWorkspaceSwitchOptions {
  waitForGateway?: boolean; targetWorkspaceKey?: string; organizationId?: string; organizationName?: string; namespaceName?: string;
}

export async function prepareWorkspaceSwitchReload(_o?: ReloadWorkspaceSwitchOptions): Promise<void> {}
export function abortWorkspaceSwitchReload(): void {}
export function isWorkspaceSwitchReloading(): boolean { return false; }
/** No chats or jobs run in this tab, so there is nothing to stop first. */
export async function confirmAndAbortStreamsForWorkspaceSwitch(): Promise<boolean> { return true; }

type Answer = { success: boolean; error?: string; activeNamespaceId?: string; [k: string]: unknown };

/** Move this browser to a workspace and/or team, then reload so every tab reads the new one. */
export async function switchWebWorkspace(target: { workspaceId?: string; organizationId?: string; namespaceId?: string }): Promise<Answer> {
  try {
    const res = await fetch("/settings-api/workspace", {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(target),
    });
    if (res.status === 401) { window.location.href = `/auth/login?returnTo=${encodeURIComponent("/settings#team")}`; return { success: false }; }
    const body = (await res.json().catch(() => ({ success: false, error: `HTTP ${res.status}` }))) as Answer;
    if (body.success) setTimeout(() => window.location.reload(), 0);
    return body;
  } catch {
    return { success: false, error: "Couldn't switch workspace. Check your connection and try again." };
  }
}
