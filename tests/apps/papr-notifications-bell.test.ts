// @vitest-environment jsdom
/**
 * Published apps: papr.notify talks to the host's /api/notify, and <papr-notifications> shows the
 * visitor's notices with the app's buttons. A press reaches papr.onNotificationAction.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const notices = [
  { key: "app:pub:approval.needed:r1", kind: "approval.needed", type: "condition", level: "priority", title: "Approve Acme", state: "open",
    createdAt: "2026-11-30T10:00:00Z", source: { id: "pub", name: "CRM" }, actions: [{ label: "Approve", intent: "app:approve" }, { label: "Open", intent: "open" }] },
  { key: "app:pub:deal.won:d1", kind: "deal.won", type: "event", level: "fyi", title: "Acme closed", state: "open", createdAt: "2026-11-30T11:00:00Z", source: { id: "pub", name: "CRM" } },
];
let claimNext: { key: string; kind: string; action: string }[] = [];
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("papr.notify + <papr-notifications> on the web", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.resetModules();
    delete (window as { paprAPI?: unknown }).paprAPI;
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (path.endsWith("/actions/claim")) return new Response(JSON.stringify({ actions: claimNext.splice(0) }), { status: 200 });
      if (path.endsWith("/list")) return new Response(JSON.stringify({ notices }), { status: 200 });
      if (path.endsWith("/send")) {
        const b = JSON.parse(String(init?.body));
        return b.kind === "nope" ? new Response(JSON.stringify({ error: "not declared (declared: deal.won)" }), { status: 400 })
          : new Response(JSON.stringify({ sent: true, kind: b.kind }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ""; });

  it("papr.notify posts to /api/notify/send; an undeclared kind throws; signed out says so", async () => {
    const { notify } = await import("../../src/resources/mini-app-sdk/papr-notify.ts");
    expect(await notify({ kind: "deal.won", title: "Acme closed" })).toEqual({ sent: true, kind: "deal.won" });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/notify/send");
    await expect(notify({ kind: "nope", title: "x" })).rejects.toThrow("declared: deal.won");
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "Sign in" }), { status: 401 }));
    expect(await notify({ kind: "deal.won", title: "x" })).toEqual({ sent: false, reason: "signed-out" });
  });

  it("the bell counts what's new, opens to the list, marks FYIs seen, and hands a press to the app", async () => {
    const { onNotificationAction } = await import("../../src/resources/mini-app-sdk/papr-notify.ts");
    await import("../../src/resources/mini-app-sdk/papr-notifications.ts");
    const pressed: unknown[] = [];
    onNotificationAction((a) => { pressed.push(a); });
    const el = document.createElement("papr-notifications");
    document.body.appendChild(el);
    await flush(); await flush();
    const root = el.shadowRoot!;
    expect(root.querySelector(".n")?.textContent).toBe("2");
    (root.querySelector(".b") as HTMLButtonElement).click();
    await flush(); await flush();
    expect(fetchMock.mock.calls.find((c) => String(c[0]).endsWith("/mark"))?.[1]?.body).toBe(JSON.stringify({ keys: ["app:pub:deal.won:d1"], state: "seen" }));
    expect(root.querySelector(".n")?.textContent).toBe("1");
    expect([...root.querySelectorAll(".i b")].map((b) => b.textContent)).toEqual(["Approve Acme", "Acme closed"]);
    const approve = [...root.querySelectorAll(".a button")].find((b) => b.textContent === "Approve") as HTMLButtonElement;
    expect([...approve.parentElement!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Approve", "Done"]);
    approve.click();
    await flush();
    expect(pressed).toEqual([{ key: "r1", kind: "approval.needed", action: "approve" }]);
  });

  it("a press made in Papr Work while the app was closed reaches onNotificationAction once, on load", async () => {
    claimNext = [{ key: "r9", kind: "approval.needed", action: "reject" }];
    const { onNotificationAction } = await import("../../src/resources/mini-app-sdk/papr-notify.ts");
    const pressed: unknown[] = [];
    onNotificationAction((a) => { pressed.push(a); });
    await flush(); await flush();
    expect(pressed).toEqual([{ key: "r9", kind: "approval.needed", action: "reject" }]);
    document.dispatchEvent(new Event("visibilitychange"));
    await flush(); await flush();
    expect(pressed).toHaveLength(1);
  });

  it("hides inside Papr Work and when signed out", async () => {
    await import("../../src/resources/mini-app-sdk/papr-notifications.ts");
    (window as { paprAPI?: unknown }).paprAPI = { invoke: vi.fn() };
    const inApp = document.createElement("papr-notifications");
    document.body.appendChild(inApp);
    expect(inApp.hidden).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    delete (window as { paprAPI?: unknown }).paprAPI;
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 401 }));
    const out = document.createElement("papr-notifications");
    document.body.appendChild(out);
    await flush(); await flush();
    expect(out.hidden).toBe(true);
  });
});
