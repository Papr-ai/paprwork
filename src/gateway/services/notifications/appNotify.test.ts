import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../utils/cloudApiClient.js", () => ({ cloudApiFetch: (...a: unknown[]) => fetchMock(...a) }));
const resolveGroup = vi.fn(() => true);
vi.mock("./NoticeService.js", () => ({ getNoticeService: () => ({ resolveGroup }) }));
vi.mock("../collab/mentions.js", () => ({ canonicalAppId: async (id: string) => `pub-${id}` }));
vi.mock("../AppService.js", () => ({ getAppService: () => ({ getAppPath: async () => null }) }));

const { sendToTeammates, appNotice, resolveAppItem } = await import("./appNotify.js");
const res = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

describe("papr.notify({ to })", () => {
  beforeEach(() => fetchMock.mockReset());

  it("posts unique teammate ids and the notice to the server", async () => {
    fetchMock.mockResolvedValue(res(200, { sent: ["u2"] }));
    const out = await sendToTeammates(["u2", "u2", "", 3], { key: "k", kind: "task.assigned", title: "t" });
    expect(out).toEqual({ sent: ["u2"] });
    const [path, opts] = fetchMock.mock.calls[0];
    expect(path).toBe("/v1/cloud/notices/send");
    expect(opts.body).toEqual({ to: ["u2"], notice: { key: "k", kind: "task.assigned", title: "t" } });
  });

  it("refuses an empty list without calling the server", async () => {
    await expect(sendToTeammates([], {})).rejects.toThrow(/teammate user ids/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces the server's reason (outside the org, rate limit) and an old server", async () => {
    fetchMock.mockResolvedValueOnce(res(403, { detail: "Some of those people aren't in your organization" }));
    await expect(sendToTeammates(["x"], {})).rejects.toThrow("aren't in your organization");
    fetchMock.mockResolvedValueOnce(res(404, {}));
    await expect(sendToTeammates(["x"], {})).rejects.toThrow(/isn't available on this server yet/);
  });

  const check = { kind: { id: "approval.needed", label: "Approval", level: "priority" as const }, level: "fyi" as const };

  it("FYI is an event with Open; no due or buttons leak in", () => {
    const n = appNotice("crm", "CRM", check, "r1", { title: "Acme closed", due: "2026-12-05", actions: [{ label: "Approve", id: "approve" }] });
    expect(n).toMatchObject({ type: "event", level: "fyi", key: "app:crm:approval.needed:r1", actions: [{ label: "Open", intent: "open" }] });
    expect(n.resolveGroup).toBeUndefined();
    expect(n.due).toBeUndefined();
  });

  it("an action item is a priority condition with the app's buttons, due and a resolve group", () => {
    const n = appNotice("crm", "CRM", check, "r1", { title: "Approve Acme", needsAction: true, due: "2026-12-05",
      actions: [{ label: "Approve", id: "approve" }, { label: "bad", id: "no spaces!" }, { label: "Reject", id: "reject" }] });
    expect(n).toMatchObject({ type: "condition", level: "priority", due: "2026-12-05", resolveGroup: "app:crm:item:r1" });
    expect(n.actions).toEqual([{ label: "Approve", intent: "app:approve" }, { label: "Reject", intent: "app:reject" }, { label: "Open", intent: "open" }]);
  });

  it("resolve clears it here and asks the server to clear it for teammates", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ resolved: 2 }) });
    expect(await resolveAppItem("local1", "r1")).toEqual({ resolved: true, teammates: 2 });
    expect(resolveGroup).toHaveBeenCalledWith("app:pub-local1:item:r1");
    expect(fetchMock.mock.calls[0][1].body).toEqual({ group: "app:pub-local1:item:r1" });
  });

  it("resolve still clears your copy when the server can't (older server, outage)", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    expect(await resolveAppItem("local1", "r1")).toEqual({ resolved: true, teammates: 0 });
  });
});
