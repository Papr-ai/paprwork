import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  bindRuntimeAudit,
  connectorAudit,
  issueTicket,
  runtimeAuditHeaders,
} from "./connectorAudit.js";
import { assertTunnelAllowed, dispatchTunnel } from "./apiTunnel.js";
import { admitJobStart } from "./jobState.js";

const ref = { namespaceId: "ns", slug: "sample" };
const caller = {
  userId: "synthetic-actor",
  subject: "test",
  sessionToken: "",
  auditId: randomUUID(),
};

it("accepts only one-use correlation tickets and keeps concurrent identities apart", async () => {
  const link = issueTicket(caller.auditId)!;
  function read(ticket: string) {
    const req = { get: () => ticket };
    return new Promise<string>((resolve) => {
      bindRuntimeAudit(req as never, { locals: {} } as never, () => {
        void Promise.resolve().then(() =>
          resolve(runtimeAuditHeaders()["X-Papr-Audit-Id"]),
        );
      });
    });
  }
  const [first, replay, invented] = await Promise.all([
    read(link.ticket),
    read(link.ticket),
    read(caller.auditId),
  ]);
  expect(first).toBe(caller.auditId);
  expect(new Set([first, replay, invented]).size).toBe(3);
  expect(runtimeAuditHeaders()).toEqual({});
  expect(
    JSON.stringify(connectorAudit(first, caller.userId, "test-client", "app")),
  ).not.toMatch(/synthetic-actor|test-client/);
});

it("does not accept alternative context in the request path", () => {
  for (const query of [
    "slug=other",
    "namespaceId=x",
    "s%6Cug=x",
    "x=a?b&slug=c",
    "includeOutput=true",
  ]) {
    expect(() =>
      assertTunnelAllowed({
        ...ref,
        method: "GET",
        path: `/api/jobs/status/j?${query}`,
      }),
    ).toThrow();
  }
});

it("filters status and immediate run results at the boundary, even on an old upstream", async () => {
  const fetcher = vi.fn(async () =>
    Response.json({
      id: "j",
      status: "completed",
      lastRunAt: "2026-01-01T00:00:00Z",
      ownerKey: "hidden",
      lastOutput: "hidden",
      stdout: "hidden",
      error: "hidden",
      extra: { secret: "hidden" },
    }),
  );
  for (const endpoint of [
    { method: "GET", path: "/api/jobs/status/j" },
    { method: "POST", path: "/api/jobs/run" },
  ] as const) {
    const result = await dispatchTunnel(
      1,
      caller,
      { ...ref, ...endpoint },
      fetcher,
    );
    expect(result.body).toEqual({
      id: "j",
      status: "completed",
      lastRunAt: "2026-01-01T00:00:00Z",
    });
  }
});

it("limits starts independently by user, namespace, app and minute", () => {
  for (let i = 0; i < 12; i++)
    expect(admitJobStart("a", "n", "s", 0)).toBe(true);
  expect(admitJobStart("a", "n", "s", 100)).toBe(false);
  expect(admitJobStart("b", "n", "s", 100)).toBe(true);
  expect(admitJobStart("a", "x", "s", 100)).toBe(true);
  expect(admitJobStart("a", "n", "z", 100)).toBe(true);
  expect(admitJobStart("a", "n", "s", 60000)).toBe(true);
});
