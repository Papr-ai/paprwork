import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.mock("../../utils/cloudApiClient.js", () => ({ cloudApiFetch: (...a: unknown[]) => fetchMock(...a) }));
const mentionMock = vi.fn();
vi.mock("../collab/mentions.js", () => ({ sendMention: (...a: unknown[]) => mentionMock(...a) }));
vi.mock("../AppService.js", () => ({ getAppService: () => ({ getAppPath: async () => null }) }));

const { sendToTeammates, askTeammates } = await import("./appNotify.js");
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

  it("sends an action item as a notified mention tied to the app", async () => {
    mentionMock.mockResolvedValue([{ toUserId: "u2" }]);
    const out = await askTeammates(["u2", "u2"], { text: "Review Q4", action: { title: "Review Q4", due: "2026-12-05" }, context: { appId: "a1", appName: "CRM" } });
    expect(out).toEqual(["u2"]);
    expect(mentionMock).toHaveBeenCalledWith({ toUserIds: ["u2"], text: "Review Q4", action: { title: "Review Q4", due: "2026-12-05" }, context: { appId: "a1", appName: "CRM" }, notify: true });
  });
});
