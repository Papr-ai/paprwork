import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { memoryCommons, registerCompanyTools } from "./companyTools.js";
import type { CommonsCall } from "../../../core/scout/companies.js";

async function connect(call: CommonsCall) {
  const server = new McpServer({ name: "t", version: "0" });
  registerCompanyTools(server, call);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("company tools (MCP)", () => {
  it("lists both read-only tools", async () => {
    const c = await connect(vi.fn());
    const tools = (await c.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["papr_enrich_companies", "papr_find_companies"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(tools.find((t) => t.name === "papr_find_companies")?.description).toContain("papr_enrich_companies");
  });

  it("finds lookalikes and returns text plus structured results", async () => {
    const call = vi.fn<CommonsCall>(async () => ({ data: { results: [{ score: 0.9, why: { seed_overlap: 0.5 }, record: { domain: "weaviate.io", name: "Weaviate" } }] } }));
    const c = await connect(call);
    const r = await c.callTool({ name: "papr_find_companies", arguments: { like: ["pinecone.io"] } });
    expect((r.content as { text: string }[])[0].text).toContain("Weaviate (weaviate.io)");
    expect(r.structuredContent).toMatchObject({ mode: "lookalike", companies: [{ domain: "weaviate.io" }] });
  });

  it("returns errors as tool errors, not exceptions", async () => {
    const c = await connect(vi.fn());
    const r = await c.callTool({ name: "papr_find_companies", arguments: {} });
    expect(r.isError).toBe(true);
  });

  it("calls memory as the signed-in caller", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: { results: [], not_found: ["x.io"] } }), { status: 200 }));
    const call = memoryCommons("https://memory.example", { sessionToken: "r:sess", userId: "u1", subject: "s" }, fetchImpl as unknown as typeof fetch);
    await call("POST", "/entities", { ids: ["x.io"] });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://memory.example/v1/commons/entities");
    expect((init.headers as Record<string, string>)["X-Session-Token"]).toBe("r:sess");
  });
});
