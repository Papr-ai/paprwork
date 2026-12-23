import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { BuildError, memoryBuildApi, registerBuildTools, runText, type BuildApi } from "./buildTools.js";

const caller = { sessionToken: "r:sess", userId: "u1", subject: "s" };
const RID = "a".repeat(32);

async function connect(api: BuildApi) {
  const server = new McpServer({ name: "t", version: "0" });
  registerBuildTools(server, api);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const txt = (r: { content: unknown }) => (r.content as { text: string }[])[0].text;

describe("build tools", () => {
  it("papr_build_app and papr_ask_pen are marked as making changes; status is read-only", async () => {
    const c = await connect({ start: async () => ({ runId: RID, chatId: "claude-1", status: "running" }), get: async () => ({ runId: RID, chatId: "claude-1", status: "running" }) });
    const tools = (await c.listTools()).tools;
    expect(tools.find((t) => t.name === "papr_build_app")!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "papr_ask_pen")!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "papr_build_status")!.annotations?.readOnlyHint).toBe(true);
  });

  it("start returns the run and chat ids", async () => {
    let seen: [string, string | undefined] | undefined;
    const c = await connect({ start: async (p, chat) => { seen = [p, chat]; return { runId: RID, chatId: "claude-1", status: "running" }; }, get: async () => { throw new Error(); } });
    const r = await c.callTool({ name: "papr_build_app", arguments: { request: "build a CRM", chatId: "claude-1" } });
    expect(seen).toEqual(["build a CRM", "claude-1"]);
    expect(r.structuredContent).toMatchObject({ runId: RID, chatId: "claude-1", status: "running", buildUrl: `https://apps.papr.ai/build/${RID}` });
    expect(txt(r)).toContain(`https://apps.papr.ai/build/${RID}`);
  });

  it("tags the run as a build or an ask, so the card knows to expect an app or an answer", async () => {
    const c = await connect({ start: async () => ({ runId: RID, chatId: "claude-1", status: "running" }), get: async () => { throw new Error(); } });
    const b = await c.callTool({ name: "papr_build_app", arguments: { request: "build a CRM" } });
    const a = await c.callTool({ name: "papr_ask_pen", arguments: { request: "research Acme" } });
    expect(b.structuredContent).toMatchObject({ kind: "build" });
    expect(a.structuredContent).toMatchObject({ kind: "ask", buildUrl: `https://apps.papr.ai/build/${RID}?k=ask` });
  });

  it("rejects a chat id from another channel", async () => {
    const c = await connect({ start: async () => { throw new Error("should not run"); }, get: async () => { throw new Error(); } });
    const r = await c.callTool({ name: "papr_build_app", arguments: { request: "x", chatId: "imessage-1" } });
    expect(r.isError).toBe(true);
  });

  it("done returns Pen's answer", async () => {
    const c = await connect({ start: async () => { throw new Error(); }, get: async () => ({ runId: RID, chatId: "claude-1", status: "done", message: "Built it: https://apps.papr.ai/ns/crm" }) });
    const r = await c.callTool({ name: "papr_build_status", arguments: { runId: RID } });
    expect(txt(r)).toBe("Built it: https://apps.papr.ai/ns/crm");
  });

  it("errors come back as plain text", async () => {
    const c = await connect({ start: async () => { throw new BuildError("Too many builds started in a minute. Wait a moment and try again."); }, get: async () => { throw new Error(); } });
    const r = await c.callTool({ name: "papr_build_app", arguments: { request: "x" } });
    expect(r.isError).toBe(true);
    expect(txt(r)).toMatch(/Too many builds/);
  });
});

describe("build card", () => {
  it("one card per run: papr_build_app opens it, Claude's status check draws none, the card polls an app-only tool", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerBuildTools(server, { start: async () => ({ runId: RID, chatId: "claude-1", status: "running" }), get: async () => ({ runId: RID, chatId: "claude-1", status: "running" }) }, { cardUri: "ui://papr/card/build.x.html" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const tools = (await client.listTools()).tools;
    const meta = (n: string) => (tools.find((t) => t.name === n)?._meta as { ui?: { resourceUri: string; visibility?: string[] } } | undefined)?.ui;
    expect(meta("papr_build_app")!.resourceUri).toBe("ui://papr/card/build.x.html");
    expect(meta("papr_build_status")).toBeUndefined();
    // Hosts hide app-only tools from the model; listTools here is the raw server view.
    expect(meta("papr_build_card_status")!.visibility).toEqual(["app"]);
    const started = await client.callTool({ name: "papr_build_app", arguments: { request: "a to-do app" } });
    expect((started.content as { text: string }[])[0].text).toMatch(/Don't call papr_build_status to poll/);
  });
});

describe("runText", () => {
  it("covers every status", () => {
    expect(runText({ runId: RID, chatId: "c", status: "running" })).toMatch(/still working/);
    expect(runText({ runId: RID, chatId: "c", status: "running", progress: { say: "Making the table.", items: [{ kind: "data", label: "t" }] } }))
      .toMatch(/"Making the table\." 1 thing made so far/);
    expect(runText({ runId: RID, chatId: "claude-9", status: "needs_input", message: "Which table?" })).toMatch(/Which table\?[\s\S]*claude-9/);
    const t = runText({ runId: RID, chatId: "claude-9", status: "needs_input", message: "x",
      progress: { ask: { question: "Should I send them?", options: ["Let me check first", "Send them now"], recommended: 0 } } });
    expect(t).toContain("- Let me check first (Pen's pick)");
    expect(t).toContain("own words");
    expect(t).not.toMatch(/Reply 1/);
    expect(runText({ runId: RID, chatId: "c", status: "failed", error: "no answer" })).toBe("The build didn't finish: no answer You can try again with papr_build_app.");
  });
});

describe("memoryBuildApi", () => {
  it("posts to memory as the caller", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ runId: RID, chatId: "claude-1", status: "running" }), { status: 200 });
    }) as unknown as typeof fetch;
    await memoryBuildApi("https://memory.papr.ai/", caller, f).start("build it");
    expect(seen[0].url).toBe("https://memory.papr.ai/v1/cloud/agent-runs");
    expect((seen[0].init.headers as Record<string, string>)["X-Session-Token"]).toBe("r:sess");
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ prompt: "build it" });
  });

  it("404 means no such build", async () => {
    const f = (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch;
    await expect(memoryBuildApi("https://m", caller, f).get(RID)).rejects.toThrow(/No such build/);
  });
});
