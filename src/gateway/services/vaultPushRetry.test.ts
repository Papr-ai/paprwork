import { describe, expect, it } from "vitest";
import {
  VAULT_PUSH_RETRY_DELAYS_MS,
  isRetryableVaultPushError,
  vaultPushErrorStatus,
  vaultPushRetryDelayMs,
} from "./vaultPushRetry.js";

const withStatus = (status: number, msg = `Vault sync failed (${status})`) =>
  Object.assign(new Error(msg), { status });

describe("vaultPushRetry", () => {
  it("retries server errors, rate limits and transport failures", () => {
    expect(isRetryableVaultPushError(withStatus(503), "Vault sync failed (503)")).toBe(true);
    expect(isRetryableVaultPushError(withStatus(500), "x")).toBe(true);
    expect(isRetryableVaultPushError(withStatus(429), "x")).toBe(true);
    expect(isRetryableVaultPushError(new Error("fetch failed"), "fetch failed")).toBe(true);
    expect(isRetryableVaultPushError(new Error("Vault sync paused after platform errors"), "Vault sync paused")).toBe(true);
  });

  it("does not retry answers a retry would repeat", () => {
    expect(isRetryableVaultPushError(withStatus(403), "Not a member")).toBe(false);
    expect(isRetryableVaultPushError(withStatus(401), "x")).toBe(false);
    expect(isRetryableVaultPushError(withStatus(402), "No active subscription for vault sync")).toBe(false);
    expect(isRetryableVaultPushError(new Error("No active subscription"), "No active subscription")).toBe(false);
  });

  it("backs off 30s, 2m, 5m, then holds at 15m", () => {
    expect([0, 1, 2, 3, 4, 9].map(vaultPushRetryDelayMs)).toEqual([
      30_000, 120_000, 300_000, 900_000, 900_000, 900_000,
    ]);
    expect(vaultPushRetryDelayMs(-1)).toBe(VAULT_PUSH_RETRY_DELAYS_MS[0]);
  });

  it("reads the status from the error", () => {
    expect(vaultPushErrorStatus(withStatus(503))).toBe(503);
    expect(vaultPushErrorStatus(new Error("x"))).toBe(0);
    expect(vaultPushErrorStatus(null)).toBe(0);
  });
});
