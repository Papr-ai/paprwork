import { describe, expect, it, vi } from "vitest";

const getApp = vi.fn();
vi.mock("../../src/gateway/services/AppService.js", () => ({
  getAppService: () => ({ getApp }),
}));

import { allTools } from "../../src/core/tools/index.js";
import { openAppBesideChatTool } from "../../src/core/tools/openApp.js";
import { MEASURED_CORE_TOOL_IDS } from "../../src/gateway/services/agent/toolDeferral.js";

type Exec = (input: unknown) => Promise<Record<string, unknown>>;
const run = (appId: string) =>
  (openAppBesideChatTool.execute as unknown as Exec)({ appId });

describe("open_app_beside_chat", () => {
  it("is registered and always loaded (no find_tools round-trip)", () => {
    expect(allTools.map((t) => t.id)).toContain("open_app_beside_chat");
    expect(MEASURED_CORE_TOOL_IDS).toContain("open_app_beside_chat");
  });

  it("returns appId and title for an installed app", async () => {
    getApp.mockResolvedValueOnce({ id: "app-1", title: "Papr · Data Room" });
    const out = await run("app-1");
    expect(out.success).toBe(true);
    expect(out.data).toMatchObject({ appId: "app-1", title: "Papr · Data Room" });
  });

  it("fails with an install hint when the app is not on this machine", async () => {
    getApp.mockResolvedValueOnce(null);
    const out = await run("missing");
    expect(out.success).toBe(false);
    expect(String(out.hint)).toContain("install_cloud_app");
  });
});
