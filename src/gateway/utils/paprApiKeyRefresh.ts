/**
 * Recover from a rotated PAPR_API_KEY without an app restart.
 *
 * When the memory server rejects the stored key (401), ask the Electron main
 * process to re-fetch the namespace key from Parse — the same step that runs at
 * startup. Main authenticates with the Auth0/Parse session (not the API key),
 * stores the new key and pushes it to the gateway, so the caller can retry.
 *
 * Single-flight, and at most one attempt per REFRESH_COOLDOWN_MS so a genuinely
 * revoked account cannot loop.
 */

import { randomUUID } from "node:crypto";
import { paprSignedIn, paprSignedOut } from "../services/notifications/rootConditions.js";

const REFRESH_COOLDOWN_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 30_000;

let inFlight: Promise<boolean> | null = null;
let lastAttemptAt = 0;
/** Main said only a fresh sign-in can fix this: stop asking until restart/sign-in. */
let signInRequired = false;

interface RefreshResultMessage {
  type: "REFRESH_PAPR_API_KEY_RESULT";
  requestId: string;
  ok: boolean;
  changed?: boolean;
  signInRequired?: boolean;
  error?: string;
}

function isResult(msg: unknown, requestId: string): msg is RefreshResultMessage {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { type?: unknown }).type === "REFRESH_PAPR_API_KEY_RESULT" &&
    (msg as { requestId?: unknown }).requestId === requestId
  );
}

/** Minimal IPC surface so tests can stand in for the Electron main process. */
export interface RefreshIpc {
  send?: (msg: Record<string, unknown>) => unknown;
  connected?: boolean;
  on(event: "message", fn: (msg: unknown) => void): unknown;
  off(event: "message", fn: (msg: unknown) => void): unknown;
}

function canAskMain(ipc: RefreshIpc, isTestRun: boolean): boolean {
  if (isTestRun) return false;
  return typeof ipc.send === "function" && ipc.connected === true;
}

function askMainToRefresh(ipc: RefreshIpc): Promise<boolean> {
  const requestId = randomUUID();
  return new Promise<boolean>((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      ipc.off("message", onMessage);
      resolve(ok);
    };
    const onMessage = (msg: unknown) => {
      if (!isResult(msg, requestId)) return;
      if (msg.signInRequired) {
        markPaprSignInRequired();
      } else if (!msg.ok) {
        console.warn("[PaprKeyRefresh] Main could not refresh key:", msg.error);
      }
      done(msg.ok && msg.changed === true);
    };
    const timer = setTimeout(() => {
      console.warn("[PaprKeyRefresh] Timed out waiting for main process");
      done(false);
    }, REFRESH_TIMEOUT_MS);
    ipc.on("message", onMessage);
    try {
      ipc.send!({ type: "REFRESH_PAPR_API_KEY", requestId });
    } catch (error) {
      console.warn("[PaprKeyRefresh] IPC send failed:", (error as Error).message);
      done(false);
    }
  });
}

/**
 * Called after the memory server answered 401 for the stored key.
 * Resolves true when a different key is now active and the request is worth retrying.
 */
export function refreshPaprApiKeyAfter401(
  ipc: RefreshIpc = process as unknown as RefreshIpc,
  isTestRun = !!process.env.VITEST || process.env.NODE_ENV === "test",
): Promise<boolean> {
  if (inFlight) return inFlight;
  if (signInRequired) return Promise.resolve(false);
  if (!canAskMain(ipc, isTestRun)) return Promise.resolve(false);
  if (Date.now() - lastAttemptAt < REFRESH_COOLDOWN_MS) return Promise.resolve(false);
  lastAttemptAt = Date.now();
  console.log("[PaprKeyRefresh] PAPR_API_KEY rejected (401) — re-fetching from Papr…");
  inFlight = askMainToRefresh(ipc).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** Main says only a fresh sign-in can fix the key: stop retrying and show the one notice (Pen leans out). */
export function markPaprSignInRequired(): void {
  if (!signInRequired) console.warn("[PaprKeyRefresh] PAPR_API_KEY revoked — waiting for the user to sign in again");
  signInRequired = true;
  paprSignedOut();
}

/** True once main said the key is revoked and only a fresh sign-in fixes it. Callers that would
 * otherwise keep calling the memory server (the job scheduler's run lease) check this and stay quiet. */
export function isPaprSignInRequired(): boolean {
  return signInRequired;
}

/** A new key was applied (the person signed in again): allow refreshes again, clear the notice. */
export function clearPaprSignInRequired(): void {
  signInRequired = false;
  lastAttemptAt = 0;
  paprSignedIn();
}

/** Test hook. */
export function resetPaprApiKeyRefreshStateForTests(): void {
  inFlight = null;
  lastAttemptAt = 0;
  signInRequired = false;
}
