import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { memoryWorkspaceApi, registerWorkspaceTools, workspaceListText, type WorkspaceApi, type WorkspaceList } from "./workspaceTools.js";

const LIST: WorkspaceList = {
  workspaces: [
    { workspaceId: "w1", organizationId: "o1", namespaceId: "n1", name: "Amir", accountDefault: true, active: false },
    { workspaceId: "w9", organizationId: "o9", namespaceId: "n9", name: "Acme Labs", accountDefault: false, active: true },
  ],
  activeWorkspaceId: "w9",
  chosenForConnection: true,
};

async function connect(api: WorkspaceApi) {
  const server = new McpServer({ name: "t", version: "0" });
  registerWorkspaceTools(server, api);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const fake = (over: Partial<WorkspaceApi> = {}): WorkspaceApi => ({
  list: async () => LIST,
  switchTo: async (w) => (w ? { workspaceId: "w9", organizationId: "o9", namespaceId: "n9" } : { workspaceId: "w1" }),
  ...over,
});
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0].text);

describe("workspace tools", () => {
  it("registers list (read-only) and switch", async () => {
    const c = await connect(fake());
    const tools = (await c.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["papr_list_workspaces", "papr_switch_workspace"]);
    expect(tools.find((t) => t.name === "papr_list_workspaces")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "papr_switch_workspace")?.annotations?.destructiveHint).toBe(false);
  });

  it("lists with the active one marked", async () => {
    const r = await (await connect(fake())).callTool({ name: "papr_list_workspaces", arguments: {} });
    expect(textOf(r)).toContain("- Acme Labs (this chat uses it)");
    expect(textOf(r)).toContain("- Amir [account default]");
    expect(r.structuredContent).toMatchObject({ activeWorkspaceId: "w9" });
  });

  it("switches by name and says other apps are unchanged", async () => {
    const switchTo = vi.fn(fake().switchTo);
    const r = await (await connect(fake({ switchTo }))).callTool({ name: "papr_switch_workspace", arguments: { workspace: "acme" } });
    expect(switchTo).toHaveBeenCalledWith("acme");
    expect(textOf(r)).toBe("Switched to Acme Labs for AI apps connected with this Papr login (Claude, ChatGPT and other connectors). The Papr app and Pen by text keep their own workspace.");
  });

  it("default: true resets; no args is an error", async () => {
    const switchTo = vi.fn(fake().switchTo);
    const c = await connect(fake({ switchTo }));
    await c.callTool({ name: "papr_switch_workspace", arguments: { default: true } });
    expect(switchTo).toHaveBeenCalledWith(null);
    const r = await c.callTool({ name: "papr_switch_workspace", arguments: {} });
    expect(r.isError).toBe(true);
  });

  it("passes memory's not-found message through", async () => {
    const api = fake({ switchTo: async () => { throw new Error('No workspace called "x". Yours: Amir, Acme Labs.'); } });
    const r = await (await connect(api)).callTool({ name: "papr_switch_workspace", arguments: { workspace: "x" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("Yours: Amir, Acme Labs");
  });

  it("empty list text", () => {
    expect(workspaceListText({ workspaces: [], activeWorkspaceId: null, chosenForConnection: false })).toMatch(/No workspaces yet/);
  });
});

describe("memoryWorkspaceApi", () => {
  it("calls memory with the AI app token + service key and forgets the cached caller after a switch", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      new Response(JSON.stringify(url.endsWith("/workspaces") ? LIST : { workspaceId: "w9", organizationId: "o9", namespaceId: "n9" }), { status: 200 }),
    );
    const forget = vi.fn();
    const api = memoryWorkspaceApi("https://memory.test/", "svc", "tok", forget, fetchImpl as unknown as typeof fetch);
    await api.list();
    expect(forget).not.toHaveBeenCalled();
    await api.switchTo("Acme Labs");
    const [url, init] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe("https://memory.test/v1/cloud/mcp/workspace");
    expect(init.headers).toMatchObject({ authorization: "Bearer tok", "x-papr-service-key": "svc" });
    expect(JSON.parse(String(init.body))).toEqual({ workspace: "Acme Labs" });
    expect(forget).toHaveBeenCalledOnce();
    await api.switchTo(null);
    expect(JSON.parse(String((fetchImpl.mock.calls[2] as unknown as [string, RequestInit])[1].body))).toEqual({ reset: true });
  });

  it("does not forget the caller when the switch fails", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ detail: { code: "workspace_not_found", message: "No workspace called \"x\"." } }), { status: 404 }));
    const forget = vi.fn();
    const api = memoryWorkspaceApi("https://memory.test", "svc", "tok", forget, fetchImpl as unknown as typeof fetch);
    await expect(api.switchTo("x")).rejects.toThrow('No workspace called "x".');
    expect(forget).not.toHaveBeenCalled();
  });
});
