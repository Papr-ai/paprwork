import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { AccountError, BILLING_URL, memoryAccountApi, registerAccountTools, usageLine, type AccountApi } from "./accountTools.js";

const caller = { sessionToken: "r:sess", userId: "u1", email: "a@papr.ai", displayName: "Amir", subject: "google|1", organizationId: "org1" };

async function connect(api: AccountApi) {
  const server = new McpServer({ name: "t", version: "0" });
  registerAccountTools(server, caller, api);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const fakeApi = (over: Partial<AccountApi> = {}): AccountApi => ({
  usage: async () => ({ period: "2026-11", credits: 12, usd: 4.1, allowance: { plan: "cloud", grant: 100, used: 12, state: "ok" } }),
  topup: async (usd) => ({ url: "https://checkout.stripe.com/x", usd }),
  changePlan: async (plan) => ({ plan, applied: "now" }),
  ...over,
});

describe("account tools", () => {
  it("lists the four tools", async () => {
    const c = await connect(fakeApi());
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["papr_add_credits", "papr_change_plan", "papr_get_usage", "papr_whoami"]);
  });

  it("whoami answers from the caller without a network call", async () => {
    const c = await connect(fakeApi({ usage: async () => { throw new Error("no"); } }));
    const r = await c.callTool({ name: "papr_whoami", arguments: {} });
    expect(r.structuredContent).toMatchObject({ userId: "u1", email: "a@papr.ai", organizationId: "org1", billingUrl: BILLING_URL });
  });

  it("usage reads plan, grant and used", async () => {
    const c = await connect(fakeApi());
    const r = await c.callTool({ name: "papr_get_usage", arguments: {} });
    expect((r.content as { text: string }[])[0].text).toBe("12 of 100 credits used in 2026-11 (cloud plan), about $4.10.");
  });

  it("add credits returns a checkout link, never charges", async () => {
    const c = await connect(fakeApi());
    const r = await c.callTool({ name: "papr_add_credits", arguments: { amountUsd: 25 } });
    expect(r.structuredContent).toEqual({ checkoutUrl: "https://checkout.stripe.com/x", usd: 25 });
  });

  it("change plan without a subscription points to billing", async () => {
    const c = await connect(fakeApi({ changePlan: async () => { throw new AccountError("no subscription: use checkout", 400); } }));
    const r = await c.callTool({ name: "papr_change_plan", arguments: { plan: "cloud_plus" } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({ billingUrl: BILLING_URL });
  });

  it("non-admin gets a plain error", async () => {
    const c = await connect(fakeApi({ topup: async () => { throw new AccountError("Only a workspace owner or admin can do that.", 403); } }));
    const r = await c.callTool({ name: "papr_add_credits", arguments: { amountUsd: 10 } });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0].text).toMatch(/owner or admin/);
  });
});

describe("memoryAccountApi", () => {
  it("calls memory as the caller with its session token", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ url: "https://checkout.stripe.com/y", usd: 50 }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await memoryAccountApi("https://memory.papr.ai/", caller, f).topup(50);
    expect(out.usd).toBe(50);
    expect(seen[0].url).toBe("https://memory.papr.ai/v1/credits/topup");
    expect((seen[0].init.headers as Record<string, string>)["X-Session-Token"]).toBe("r:sess");
    expect(JSON.parse(String(seen[0].init.body))).toMatchObject({ amountUsd: 50, cancelUrl: BILLING_URL });
  });

  it("surfaces memory's detail message", async () => {
    const f = (async () => new Response(JSON.stringify({ detail: "amount must be between $5 and $1000" }), { status: 400 })) as unknown as typeof fetch;
    await expect(memoryAccountApi("https://m", caller, f).topup(1)).rejects.toThrow("amount must be between $5 and $1000");
  });
});

it("usageLine falls back without an allowance", () => {
  expect(usageLine({ period: "2026-11", credits: 3, usd: 1 })).toBe("3 credits used in 2026-11, about $1.00.");
});
