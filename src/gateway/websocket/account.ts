/**
 * account:* — identity on the signed-in Papr account.
 *   account:phone-get    → { phone, verified }
 *   account:phone-start  → { phone, move? } texts a 6-digit code (move: number is on another account)
 *   account:phone-verify → { phone, code } saves the verified number
 *   account:phone-remove → removes it
 *   account:phone-hello  → Pen texts the verified number first (connect Texting)
 *   account:email-get    → { email, textOnly }  (text-only = made by texting Pen, no email yet)
 *   account:email-start  → { email, switch? } emails a 6-digit code
 *   account:email-verify → { email, code, switch? } adds it, or moves the phone to that email's account
 *   account:sessions-list   → { sessions: [{ id, label, kind, location, createdAt, lastActiveAt, current }] }
 *   account:sessions-end    → { id } logs out one device (not this one)
 *   account:sessions-others → logs out every other device, incl. AI app (MCP) connections
 * Errors keep the server's message and add `code` (phone_in_use, wrong_code, code_expired, …).
 */
import type { WebSocket } from "ws";
import type { WSMessage } from "./index.js";
import { sendError, sendResponse } from "./index.js";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export async function setupAccountHandlers(ws: WebSocket, message: WSMessage): Promise<void> {
  const p = (message.payload ?? {}) as Record<string, unknown>;
  if (message.type.startsWith("account:email-")) return handleEmail(ws, message, p);
  if (message.type.startsWith("account:sessions-")) return handleSessions(ws, message, p);
  const svc = await import("../services/accountPhone.js");
  try {
    let data;
    switch (message.type) {
      case "account:phone-get":
        data = await svc.getPhone();
        break;
      case "account:phone-start":
        if (!str(p.phone)) throw new svc.AccountPhoneError("Enter a phone number.", "invalid_phone");
        data = await svc.startPhone(str(p.phone), p.move === true);
        break;
      case "account:phone-verify":
        if (!str(p.phone) || !/^\d{6}$/.test(str(p.code))) throw new svc.AccountPhoneError("Enter the 6-digit code.", "wrong_code");
        data = await svc.verifyPhone(str(p.phone), str(p.code), p.move === true);
        break;
      case "account:phone-remove":
        data = await svc.removePhone();
        break;
      case "account:phone-hello":
        data = await svc.helloPhone();
        break;
      default:
        sendError(ws, message.id, `Unknown account message: ${message.type}`);
        return;
    }
    sendResponse(ws, { id: message.id, success: true, data });
  } catch (error) {
    if (error instanceof svc.AccountPhoneError) {
      sendResponse(ws, { id: message.id, success: false, error: error.message, data: { code: error.code, maskedEmail: error.maskedEmail ?? null, textOnly: error.textOnly } });
      return;
    }
    sendError(ws, message.id, error instanceof Error ? error : String(error));
  }
}

async function handleEmail(ws: WebSocket, message: WSMessage, p: Record<string, unknown>): Promise<void> {
  const svc = await import("../services/accountEmail.js");
  try {
    let data;
    switch (message.type) {
      case "account:email-get":
        data = await svc.getEmail();
        break;
      case "account:email-start":
        if (!str(p.email)) throw new svc.AccountEmailError("Enter your email.", "invalid_email");
        data = await svc.startEmail(str(p.email), p.switch === true);
        break;
      case "account:email-verify":
        if (!str(p.email) || !/^\d{6}$/.test(str(p.code))) throw new svc.AccountEmailError("Enter the 6-digit code.", "wrong_code");
        data = await svc.verifyEmail(str(p.email), str(p.code), p.switch === true);
        break;
      default:
        sendError(ws, message.id, `Unknown account message: ${message.type}`);
        return;
    }
    sendResponse(ws, { id: message.id, success: true, data });
  } catch (error) {
    if (error instanceof svc.AccountEmailError) {
      sendResponse(ws, { id: message.id, success: false, error: error.message,
        data: { code: error.code, other: error.other ?? null, me: error.me ?? null } });
      return;
    }
    sendError(ws, message.id, error instanceof Error ? error : String(error));
  }
}

async function handleSessions(ws: WebSocket, message: WSMessage, p: Record<string, unknown>): Promise<void> {
  const svc = await import("../services/accountSessions.js");
  try {
    let data;
    if (message.type === "account:sessions-list") data = await svc.listSessions();
    else if (message.type === "account:sessions-end") data = await svc.endSession(str(p.id));
    else if (message.type === "account:sessions-others") data = await svc.endOtherSessions();
    else return sendError(ws, message.id, `Unknown account message: ${message.type}`);
    sendResponse(ws, { id: message.id, success: true, data });
  } catch (error) {
    if (error instanceof svc.AccountSessionsError) {
      sendResponse(ws, { id: message.id, success: false, error: error.message, data: { code: error.code } });
      return;
    }
    sendError(ws, message.id, error instanceof Error ? error : String(error));
  }
}
