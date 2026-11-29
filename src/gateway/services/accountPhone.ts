/**
 * Phone number on the signed-in Papr account (Settings › Profile).
 * Memory server: /v1/cloud/account/phone (GET, DELETE), /phone/start, /phone/verify.
 */
import { cloudApiFetch } from "../utils/cloudApiClient.js";

export interface PhoneState {
  phone: string | null;
  verified: boolean;
  expiresInSeconds?: number | null;
  /** The number people text Pen at (null if the server has no line configured). */
  penLine?: string | null;
  /** True when verify moved the number here from another account. */
  moved?: boolean | null;
}

/** Error the Profile form can show as-is. `code` lets the UI react (e.g. phone_in_use). */
export class AccountPhoneError extends Error {
  constructor(message: string, readonly code: string, readonly maskedEmail?: string | null,
    readonly textOnly = false) {
    super(message);
  }
}

export function errorFromResponse(status: number, text: string): AccountPhoneError {
  let detail: unknown;
  try {
    detail = (JSON.parse(text) as { detail?: unknown }).detail;
  } catch {
    /* not JSON */
  }
  if (detail && typeof detail === "object") {
    const d = detail as { code?: string; message?: string; maskedEmail?: string | null; textOnly?: boolean };
    return new AccountPhoneError(d.message || "Couldn't update your phone number.", d.code || "error", d.maskedEmail,
      Boolean(d.textOnly));
  }
  if (status === 404) return new AccountPhoneError("Adding a phone isn't available on this server yet.", "unavailable");
  if (status === 401 || status === 403) return new AccountPhoneError("Sign in to Papr to add a phone number.", "unauthorized");
  return new AccountPhoneError(typeof detail === "string" ? detail : "Couldn't update your phone number. Try again.", "error");
}

async function call(path: string, method = "GET", body?: Record<string, string | boolean>): Promise<PhoneState> {
  const res = await cloudApiFetch(`/v1/cloud/account/phone${path}`, { method, body, timeoutMs: 20_000 });
  const text = await res.text();
  if (!res.ok) throw errorFromResponse(res.status, text);
  return JSON.parse(text) as PhoneState;
}

export const getPhone = () => call("");
export const startPhone = (phone: string, move = false) => call("/start", "POST", { phone, move });
export const verifyPhone = (phone: string, code: string, move = false) => call("/verify", "POST", { phone, code, move });
export const removePhone = () => call("", "DELETE");
/** Pen texts the verified number first, so the thread is already on the phone. */
export const helloPhone = () => call("/hello", "POST", {});
