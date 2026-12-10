import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  admitBackendAction,
  backendActionKey,
  resetBackendActionGuard,
} from "./backendActionGuard.js";

const ENV = [
  "CLOUD_BACKEND_ACTION_LIMIT_MODE",
  "CLOUD_BACKEND_ACTION_LIMIT_PER_MIN",
  "CLOUD_BACKEND_ACTION_MAX_IN_FLIGHT",
];

describe("backendActionGuard", () => {
  beforeEach(() => {
    resetBackendActionGuard();
    process.env["CLOUD_BACKEND_ACTION_LIMIT_PER_MIN"] = "5";
    process.env["CLOUD_BACKEND_ACTION_MAX_IN_FLIGHT"] = "2";
  });
  afterEach(() => {
    for (const k of ENV) delete process.env[k];
  });

  it("keys differ per app for the same user", () => {
    expect(backendActionKey({ appId: "a", userId: "u" })).not.toBe(
      backendActionKey({ appId: "b", userId: "u" }),
    );
  });

  it("enforce: rejects the 3rd concurrent call, admits again after release", () => {
    process.env["CLOUD_BACKEND_ACTION_LIMIT_MODE"] = "enforce";
    const a = admitBackendAction("k");
    const b = admitBackendAction("k");
    const c = admitBackendAction("k");
    expect(a.allowed && b.allowed).toBe(true);
    expect(c.allowed).toBe(false);
    expect(c.overLimit && c.reason).toBe("in_flight");
    a.release();
    a.release(); // idempotent
    expect(admitBackendAction("k").allowed).toBe(true);
  });

  it("enforce: rate limit per minute with Retry-After", () => {
    process.env["CLOUD_BACKEND_ACTION_LIMIT_MODE"] = "enforce";
    const t0 = 1_000_000;
    for (let i = 0; i < 5; i++) admitBackendAction("r", t0 + i).release();
    const over = admitBackendAction("r", t0 + 10);
    expect(over.allowed).toBe(false);
    expect(over.overLimit && over.reason).toBe("rate");
    expect(over.overLimit && over.retryAfterSec).toBeGreaterThan(0);
    expect(admitBackendAction("r", t0 + 61_000).allowed).toBe(true);
  });

  it("log mode (default): over-limit calls still run but are flagged", () => {
    const a = admitBackendAction("l");
    const b = admitBackendAction("l");
    const c = admitBackendAction("l");
    expect(c.allowed).toBe(true);
    expect(c.overLimit).toBe(true);
    a.release();
    b.release();
    c.release();
  });

  it("off mode admits everything", () => {
    process.env["CLOUD_BACKEND_ACTION_LIMIT_MODE"] = "off";
    for (let i = 0; i < 20; i++) expect(admitBackendAction("o").overLimit).toBe(false);
  });
});
