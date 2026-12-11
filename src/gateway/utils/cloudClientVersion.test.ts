import { describe, it, expect, vi, beforeEach } from "vitest";

const notify = vi.fn();
vi.mock("../services/notifications/NoticeService.js", () => ({ getNoticeService: () => ({ notify }) }));

describe("cloudClientVersion", () => {
  beforeEach(() => { notify.mockReset(); vi.resetModules(); });

  it("sends the desktop version when known", async () => {
    process.env.PAPRWORK_APP_VERSION = "2.7.23";
    const m = await import("./cloudClientVersion.js");
    expect(m.cloudClientVersionHeaders()).toEqual({ "X-Papr-App-Version": "2.7.23" });
    delete process.env.PAPRWORK_APP_VERSION;
    expect(m.cloudClientVersionHeaders()).toEqual({});
  });

  it("raises one 'Update Papr to continue' notice on 426", async () => {
    const m = await import("./cloudClientVersion.js");
    const res = new Response("{}", { status: 426, headers: { "X-Papr-Min-Version": "2.7.22" } });
    m.noteCloudUpdateRequired(res);
    m.noteCloudUpdateRequired(res);
    expect(notify).toHaveBeenCalledTimes(1);
    const n = notify.mock.calls[0][0];
    expect(n.title).toBe("Update Papr to continue");
    expect(n.kind).toBe("app.update_required");
    expect(n.level).toBe("urgent");
    expect(n.body).toContain("2.7.22");
  });

  it("ignores other statuses", async () => {
    const m = await import("./cloudClientVersion.js");
    m.noteCloudUpdateRequired(new Response("", { status: 403 }));
    m.noteCloudUpdateRequired(new Response("", { status: 200 }));
    expect(notify).not.toHaveBeenCalled();
  });
});
