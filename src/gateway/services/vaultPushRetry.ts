/**
 * When a vault push fails for a reason that can clear on its own (memory or Parse
 * restarting, 5xx, 429, network/timeout), push again on a backoff instead of waiting
 * for the next key change. Without this a refreshed Claude/ChatGPT sign-in could sit
 * un-uploaded for hours while cloud runs used the revoked copy (memory #964).
 */

/** 30s, 2m, 5m, then every 15m until a push succeeds. */
export const VAULT_PUSH_RETRY_DELAYS_MS = [30_000, 120_000, 300_000, 900_000] as const;

/** HTTP status attached to the push error, or 0 when none (network, timeout, local pause). */
export function vaultPushErrorStatus(err: unknown): number {
  if (err && typeof err === "object" && "status" in err) {
    const s = Number((err as { status: unknown }).status);
    return Number.isFinite(s) ? s : 0;
  }
  return 0;
}

/** True for failures worth retrying; 4xx (except 429) means a retry would get the same answer. */
export function isRetryableVaultPushError(err: unknown, message: string): boolean {
  if (/subscription/i.test(message)) return false;
  const status = vaultPushErrorStatus(err);
  if (status === 0) return true;
  return status >= 500 || status === 429;
}

/** Delay before retry number `attempt` (0-based). */
export function vaultPushRetryDelayMs(attempt: number): number {
  const i = Math.min(Math.max(0, attempt), VAULT_PUSH_RETRY_DELAYS_MS.length - 1);
  return VAULT_PUSH_RETRY_DELAYS_MS[i];
}
