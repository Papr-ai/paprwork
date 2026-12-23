/**
 * The desktop gateway client, for apps.papr.ai Settings: the same `gateway.send(type, payload)` the
 * Settings screens call, answered by POST /settings-api/rpc with the visitor's session cookie.
 * Swapped in for ui/src/lib/gateway at build time (scripts/build-settings-web.mjs).
 */
export interface GatewayResponse { id: string; success: boolean; data?: unknown; error?: string; type?: string }
export const GATEWAY_DISCONNECTED_ERROR = "Gateway disconnected";

/** Desktop-only writes the web has no copy of (the local settings file): accept and drop. */
const LOCAL_ONLY = new Set(["settings:save-profile", "settings:save-preferences", "notifications:seen"]);

async function send(type: string, payload?: unknown): Promise<GatewayResponse> {
  if (LOCAL_ONLY.has(type)) return { id: type, success: true, data: {} };
  const res = await fetch("/settings-api/rpc", {
    method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type, payload: payload ?? {} }),
  });
  if (res.status === 401) { window.location.href = `/auth/login?returnTo=${encodeURIComponent("/settings")}`; }
  const body = (await res.json().catch(() => ({ success: false, error: `HTTP ${res.status}` }))) as GatewayResponse;
  if (body.success) return { ...body, id: type };
  // Same as the desktop client: reject, with the structured details on .data (e.g. { code: "phone_in_use" }).
  const err = new Error(body.error || "Something went wrong. Try again.") as Error & { data?: unknown };
  err.data = body.data;
  throw err;
}

export const gateway = {
  send,
  isConnected: () => true,
  getConnectionState: () => "connected" as const,
  onConnectionChange: (_cb: (connected: boolean) => void) => () => {},
  cancelRequest: (_id: string) => {},
};
