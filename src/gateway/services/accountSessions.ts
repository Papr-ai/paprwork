/**
 * Where you're logged in (Settings › Profile). Memory server: /v1/cloud/account/sessions,
 * /sessions/{id} (DELETE), /sessions/logout-others. The server never returns session tokens.
 * This desktop names its own session in X-Papr-Device-Session so the server can mark it
 * "This device" and never end it from the list.
 */
import { cloudApiFetch } from "../utils/cloudApiClient.js";
import { getApiKey } from "../utils/keyResolver.js";

export interface AccountSession {
  id: string;
  label: string;
  kind: "desktop" | "web" | "mcp" | "unknown";
  location: string | null;
  createdAt: string | null;
  lastActiveAt: string | null;
  current: boolean;
}

export class AccountSessionsError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

export function sessionsErrorFromResponse(status: number, text: string): AccountSessionsError {
  let detail: unknown;
  try {
    detail = (JSON.parse(text) as { detail?: unknown }).detail;
  } catch {
    /* not JSON */
  }
  if (detail && typeof detail === "object") {
    const d = detail as { code?: string; message?: string };
    return new AccountSessionsError(d.message || "Couldn't load your devices.", d.code || "error");
  }
  if (status === 404) return new AccountSessionsError("This isn't available on this server yet.", "unavailable");
  if (status === 401 || status === 403) return new AccountSessionsError("Sign in to Papr first.", "unauthorized");
  return new AccountSessionsError("Couldn't load your devices. Try again.", "error");
}

async function deviceHeaders(): Promise<Record<string, string>> {
  const token = (await getApiKey("PAPR_SESSION_TOKEN").catch(() => null))?.trim();
  return token ? { "X-Papr-Device-Session": token } : {};
}

async function call<T>(path: string, method = "GET"): Promise<T> {
  const res = await cloudApiFetch(`/v1/cloud/account/sessions${path}`, {
    method,
    body: method === "POST" ? {} : undefined,
    headers: await deviceHeaders(),
    timeoutMs: 20_000,
  });
  const text = await res.text();
  if (!res.ok) throw sessionsErrorFromResponse(res.status, text);
  return JSON.parse(text) as T;
}

export const listSessions = () => call<{ sessions: AccountSession[] }>("");

export function endSession(id: string) {
  if (!/^[A-Za-z0-9]{1,32}$/.test(id)) throw new AccountSessionsError("That device isn't signed in anymore.", "not_found");
  return call<{ ended: number }>(`/${id}`, "DELETE");
}

export const endOtherSessions = () => call<{ ended: number }>("/logout-others", "POST");
