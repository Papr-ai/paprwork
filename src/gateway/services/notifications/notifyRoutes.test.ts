import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sendAppNotice = vi.fn();
const resolveAppItem = vi.fn();
vi.mock("./appNotify.js", () => ({
  sendAppNotice: (...a: unknown[]) => sendAppNotice(...a),
  resolveAppItem: (...a: unknown[]) => resolveAppItem(...a),
}));
vi.mock("../AppService.js", () => ({
  getAppService: () => ({ getApp: async (id: string) => (id === "ops" ? { title: "Ops Monitor" } : null) }),
}));

const { registerNotifyRoutes } = await import("./notifyRoutes.js");
const { leaseNotifyGrant, appForNotifyToken } = await import("./notifyGrants.js");

let base = "";
let server: ReturnType<express.Express["listen"]>;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  registerNotifyRoutes(app);
  await new Promise<void>((r) => { server = app.listen(0, "127.0.0.1", () => r()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => { sendAppNotice.mockReset(); resolveAppItem.mockReset(); });

const post = (path: string, body: unknown, token?: string) => fetch(`${base}${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token ? { "X-Papr-Notify-Token": token } : {}) },
  body: JSON.stringify(body),
});

describe("notify grants", () => {
  it("map a token to the run's app until released", () => {
    const g = leaseNotifyGrant("ops");
    expect(appForNotifyToken(g.env.PAPR_NOTIFY_TOKEN)).toBe("ops");
    g.release();
    expect(appForNotifyToken(g.env.PAPR_NOTIFY_TOKEN)).toBeNull();
  });

  it("give nothing to a run with no app, and expire", () => {
    expect(leaseNotifyGrant(undefined).env).toEqual({});
    const g = leaseNotifyGrant("ops", -1);
    expect(appForNotifyToken(g.env.PAPR_NOTIFY_TOKEN)).toBeNull();
  });
});

describe("/api/notifications from jobs and backend actions", () => {
  it("rejects a call without a grant", async () => {
    const r = await post("/api/notifications/send", { kind: "ops.incident", title: "x" });
    expect(r.status).toBe(401);
    expect(sendAppNotice).not.toHaveBeenCalled();
  });

  it("sends as the granted app, ignoring an appId in the body", async () => {
    sendAppNotice.mockResolvedValue({ sent: true, kind: "ops.incident", level: "priority" });
    const g = leaseNotifyGrant("ops");
    const r = await post("/api/notifications/send",
      { appId: "someone-else", kind: "ops.incident", title: "SEV2", key: "oom" }, g.env.PAPR_NOTIFY_TOKEN);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ sent: true, kind: "ops.incident", level: "priority" });
    expect(sendAppNotice.mock.calls[0][0]).toBe("ops");
    expect(sendAppNotice.mock.calls[0][1]).toBe("Ops Monitor");
    g.release();
  });

  it("an undeclared kind is a 400 with the declared list", async () => {
    sendAppNotice.mockRejectedValue(
      new Error('Notification kind "x" is not declared in metadata.json notifications.kinds (declared: none)'));
    const g = leaseNotifyGrant("ops");
    const r = await post("/api/notifications/send", { kind: "x", title: "t" }, g.env.PAPR_NOTIFY_TOKEN);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/not declared/);
    g.release();
  });

  it("a revoked grant (job exited) can't send", async () => {
    const g = leaseNotifyGrant("ops");
    g.release();
    expect((await post("/api/notifications/send", { kind: "ops.incident", title: "t" }, g.env.PAPR_NOTIFY_TOKEN)).status).toBe(401);
  });

  it("resolve clears the granted app's item", async () => {
    resolveAppItem.mockResolvedValue({ resolved: true, teammates: 1 });
    const g = leaseNotifyGrant("ops");
    const r = await post("/api/notifications/resolve", { key: "oom" }, g.env.PAPR_NOTIFY_TOKEN);
    expect(await r.json()).toEqual({ resolved: true, teammates: 1 });
    expect(resolveAppItem).toHaveBeenCalledWith("ops", "oom");
    expect((await post("/api/notifications/resolve", {}, g.env.PAPR_NOTIFY_TOKEN)).status).toBe(400);
    g.release();
  });
});
