/**
 * Email on a text-only Papr account (made by texting Pen), in Settings › Profile. #1159 flows 5–6.
 * Memory server: /v1/cloud/account/email (GET), /email/start, /email/verify.
 */
import { cloudApiFetch } from "../utils/cloudApiClient.js";

export interface EmailState {
  email: string | null;
  textOnly?: boolean;
  expiresInSeconds?: number | null;
  /** verify with switch: this account's phone moved to the email's account. */
  switched?: boolean | null;
}

export interface AccountSummary { email?: string | null; phone?: string | null; since?: string | null }

export class AccountEmailError extends Error {
  constructor(message: string, readonly code: string, readonly other?: AccountSummary, readonly me?: AccountSummary) {
    super(message);
  }
}

export function emailErrorFromResponse(status: number, text: string): AccountEmailError {
  let detail: unknown;
  try {
    detail = (JSON.parse(text) as { detail?: unknown }).detail;
  } catch {
    /* not JSON */
  }
  if (detail && typeof detail === "object") {
    const d = detail as { code?: string; message?: string; other?: AccountSummary; me?: AccountSummary };
    return new AccountEmailError(d.message || "Couldn't update your email.", d.code || "error", d.other, d.me);
  }
  if (status === 404) return new AccountEmailError("Adding an email isn't available on this server yet.", "unavailable");
  if (status === 401 || status === 403) return new AccountEmailError("Sign in to Papr first.", "unauthorized");
  return new AccountEmailError("Couldn't update your email. Try again.", "error");
}

async function call(path: string, method = "GET", body?: Record<string, string | boolean>): Promise<EmailState> {
  const res = await cloudApiFetch(`/v1/cloud/account/email${path}`, { method, body, timeoutMs: 20_000 });
  const text = await res.text();
  if (!res.ok) throw emailErrorFromResponse(res.status, text);
  return JSON.parse(text) as EmailState;
}

export const getEmail = () => call("");
export const startEmail = (email: string, switchTo = false) => call("/start", "POST", { email, switch: switchTo });
export const verifyEmail = (email: string, code: string, switchTo = false) =>
  call("/verify", "POST", { email, code, switch: switchTo });
