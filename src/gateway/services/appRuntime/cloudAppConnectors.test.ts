/**
 * apps.papr.ai Settings › Connectors: list from the vault (desktop sign-ins show too), start the
 * server sign-in with this host's callback, disconnect = vault delete.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const { runtimeFetch } = vi.hoisted(() => ({ runtimeFetch: vi.fn() }));
vi.mock("./memoryRuntimeClient.js", () => ({ runtimeFetch }));
vi.mock("../../utils/cloudApiClient.js", () => ({ getMemoryServerBaseUrl: () => "https://memory.test" }));
vi.mock("./CloudAppPreviewService.js", () => ({ getCloudAppPublicBaseUrl: () => "https://apps-dev.papr.ai" }));

import { listConnectors, startConnector } from "./cloudAppConnectors.js";

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const caller = { token: "tok", userId: "me" };
afterEach(() => runtimeFetch.mockReset());

describe("listConnectors", () => {
  it("marks services signed in on any device, flags shared and expired ones, and keeps custom servers", async () => {
    const cloud = vi.fn(async (path: string) => path.startsWith("/v1/cloud/vault/keys")
      ? ok({ keys: [
        { name: "MCP_LINEAR_OAUTH", ownerUserId: "me" },
        { name: "MCP_NOTION_OAUTH", ownerUserId: "teammate" },
        { name: "MCP_GMAIL_OAUTH", ownerUserId: "me" },
        { name: "MCP_ACME_TOOLS_OAUTH", ownerUserId: "me" },
        { name: "OPENAI_API_KEY", ownerUserId: "me" },
      ] })
      : ok({ connections: [{ serverId: "gmail", status: "needs_reauth" }] }));
    const list = await listConnectors(caller, cloud);
    const by = (id: string) => list.find((s) => s.id === id)!;
    expect(by("linear")).toMatchObject({ state: "connected", shared: false });
    expect(by("notion")).toMatchObject({ state: "connected", shared: true });
    expect(by("gmail").state).toBe("needs_reauth");
    expect(by("asana").state).toBe("disconnected");
    expect(by("acme-tools")).toMatchObject({ name: "Acme Tools", category: "Custom", state: "connected" });
    expect(list.some((s) => s.id === "openai")).toBe(false);
  });

  it("still lists when the connections status call fails", async () => {
    const cloud = vi.fn(async (path: string) => path.startsWith("/v1/cloud/vault/keys") ? ok({ keys: [{ name: "MCP_LINEAR_OAUTH" }] }) : ok({}, 500));
    expect((await listConnectors(caller, cloud)).find((s) => s.id === "linear")?.state).toBe("connected");
  });
});

describe("startConnector", () => {
  it("starts a personal server sign-in that returns to this host", async () => {
    const cloud = vi.fn(async (_p: string, init?: { body?: unknown }) => ok({ id: "abc123", authorizeUrl: "https://accounts.google.com/o?client_id=x", body: init?.body }));
    const out = await startConnector(caller, "gmail", "https://apps-dev.papr.ai/", cloud);
    expect(out).toEqual({ sessionId: "abc123", authorizeUrl: "https://accounts.google.com/o?client_id=x" });
    const [path, init] = cloud.mock.calls[0];
    expect(path).toBe("/v1/cloud/oauth/sessions");
    expect(init?.body).toMatchObject({ serverId: "gmail", origin: "cloud", audience: "user" });
  });

  it("refuses services that need an admin's client id first", async () => {
    await expect(startConnector(caller, "github", "https://apps.papr.ai", vi.fn())).rejects.toMatchObject({ status: 412 });
  });

  it("refuses unknown services", async () => {
    await expect(startConnector(caller, "nope", "https://apps.papr.ai", vi.fn())).rejects.toMatchObject({ status: 404 });
  });
});
