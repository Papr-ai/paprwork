/**
 * apps.papr.ai workspace switch: memory owns the choice; the web lists it, switches with the
 * browser's session, and falls back cleanly while memory doesn't have the route yet.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const runtimeFetch = vi.hoisted(() => vi.fn());
vi.mock("./memoryRuntimeClient.js", () => ({ runtimeFetch }));
vi.mock("../../utils/cloudApiClient.js", () => ({ getMemoryServerBaseUrl: () => "https://memory.test" }));

import { listWebWorkspaces, switchWebWorkspace } from "./cloudAppWorkspace.js";

const answer = (status: number, json: unknown) => ({ status, json: async () => json });
const LIST = {
  workspaces: [
    { workspace_id: "ws1", organization_id: "org1", namespace_id: "ns1", name: "Papr", account_default: true, active: false },
    { workspace_id: "ws2", organization_id: "org2", namespace_id: "ns3", name: "Acme", account_default: false, active: true },
  ],
  active: { workspace_id: "ws2", organization_id: "org2", namespace_id: "ns3", name: "Acme" },
  namespaces: [{ id: "ns2", name: "Main" }, { id: "ns3", name: "Sales" }],
};

afterEach(() => vi.clearAllMocks());

describe("list", () => {
  it("reads this browser's workspaces with its session", async () => {
    runtimeFetch.mockResolvedValue(answer(200, LIST));
    const out = await listWebWorkspaces("r:web");
    expect(out?.active).toMatchObject({ workspaceId: "ws2", namespaceId: "ns3", name: "Acme" });
    expect(out?.workspaces.map((w) => w.workspaceId)).toEqual(["ws1", "ws2"]);
    expect(out?.namespaces.map((n) => n.id)).toEqual(["ns2", "ns3"]);
    const [url, init] = runtimeFetch.mock.calls[0];
    expect(url).toBe("https://memory.test/v1/cloud/account/workspaces");
    expect(init.headers["X-Session-Token"]).toBe("r:web");
  });

  it("memory without the route → null (Team falls back to the account's workspace)", async () => {
    runtimeFetch.mockResolvedValue(answer(404, { detail: "Not Found" }));
    expect(await listWebWorkspaces("r:web")).toBeNull();
  });
});

describe("switch", () => {
  it("posts the workspace and team and returns the new session", async () => {
    runtimeFetch.mockResolvedValue(answer(200, { sessionToken: "r:new", workspaceId: "ws2", organizationId: "org2", namespaceId: "ns3", name: "Acme" }));
    const out = await switchWebWorkspace("r:web", { workspaceId: "ws2", namespaceId: "ns3" }, true);
    expect(out).toEqual({ sessionToken: "r:new", workspaceId: "ws2", organizationId: "org2", namespaceId: "ns3", name: "Acme" });
    const [url, init] = runtimeFetch.mock.calls[0];
    expect(url).toBe("https://memory.test/v1/cloud/account/workspace");
    expect(JSON.parse(init.body)).toEqual({ workspace: "ws2", namespaceId: "ns3", endCurrent: true });
  });

  it("a team alone picks the workspace that owns its organization", async () => {
    runtimeFetch
      .mockResolvedValueOnce(answer(200, LIST))
      .mockResolvedValueOnce(answer(200, { sessionToken: "r:new", workspaceId: "ws1", organizationId: "org1", namespaceId: "ns9" }));
    await switchWebWorkspace("r:web", { organizationId: "org1", namespaceId: "ns9" });
    expect(JSON.parse(runtimeFetch.mock.calls[1][1].body)).toEqual({ workspace: "ws1", namespaceId: "ns9", endCurrent: false });
  });

  it("memory's reason comes through (not a member, wrong team)", async () => {
    runtimeFetch.mockResolvedValue(answer(404, { detail: { code: "team_not_found", message: "That team isn't in this workspace." } }));
    await expect(switchWebWorkspace("r:web", { workspaceId: "ws1", namespaceId: "nsX" })).rejects.toMatchObject({
      message: "That team isn't in this workspace.", code: "team_not_found" });
  });

  it("memory without the route says switching isn't available yet", async () => {
    runtimeFetch.mockResolvedValue(answer(404, { detail: "Not Found" }));
    await expect(switchWebWorkspace("r:web", { workspaceId: "ws1" })).rejects.toMatchObject({ code: "unavailable" });
  });
});
