/** /chat-api relays the visitor's session to memory's agent-runs (the real Pen), nothing more. */
import { describe, expect, it } from "vitest";
import express from "express";
import { registerChatRoutes } from "./cloudAppChatRoutes.js";

type Call = { url: string; init: RequestInit };

async function setup(reply: (c: Call) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  let token: string | undefined;
  const app = express();
  registerChatRoutes(app, { getSessionToken: () => token, getExternalUserId: () => undefined, getSessionEmail: () => undefined } as never, {
    memoryBaseUrl: "http://memory.test",
    fetch: async (url, init) => {
      const c = { url, init };
      calls.push(c);
      const r = reply(c);
      return new Response(JSON.stringify(r.body), { status: r.status });
    },
  });
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const go = (path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/chat-api${path}`, body === undefined ? { headers } : {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { calls, go, signIn: () => { token = "r:tok"; }, close: () => server.close() };
}

describe("/chat-api", () => {
  it("needs sign-in, then starts a web run as the visitor", async () => {
    const t = await setup(() => ({ status: 200, body: { runId: "a".repeat(32), chatId: "web-1", status: "running" } }));
    try {
      expect((await t.go("/send", { text: "hi" })).status).toBe(401);
      expect(t.calls).toHaveLength(0);
      t.signIn();
      const r = await t.go("/send", { text: " build a CRM ", chatId: "web-1" });
      expect(await r.json()).toMatchObject({ chatId: "web-1", status: "running" });
      expect(t.calls[0].url).toBe("http://memory.test/v1/cloud/agent-runs");
      expect(JSON.parse(String(t.calls[0].init.body))).toEqual({ prompt: "build a CRM", source: "web", thinking: true, chatId: "web-1" });
      expect((t.calls[0].init.headers as Record<string, string>)["X-Session-Token"]).toBe("r:tok");
      // A chat id from another surface is dropped: memory mints a fresh web chat.
      await t.go("/send", { text: "x", chatId: "claude-abc" });
      expect(JSON.parse(String(t.calls[1].init.body))).toEqual({ prompt: "x", source: "web", thinking: true });
      // The model and thinking picked in the composer; junk model ids never reach memory.
      await t.go("/send", { text: "y", model: "claude-opus-5-5", thinking: false });
      expect(JSON.parse(String(t.calls[2].init.body))).toEqual({ prompt: "y", source: "web", thinking: false, model: "claude-opus-5-5" });
      await t.go("/send", { text: "z", model: "../../etc" });
      expect(JSON.parse(String(t.calls[3].init.body))).toEqual({ prompt: "z", source: "web", thinking: true });
    } finally { t.close(); }
  });

  it("stops a turn as the visitor", async () => {
    const t = await setup(() => ({ status: 200, body: { runId: "c".repeat(32), chatId: "web-1", status: "done" } }));
    t.signIn();
    try {
      expect((await t.go(`/runs/${"c".repeat(32)}/stop`, {})).status).toBe(200);
      expect(t.calls[0].url).toBe(`http://memory.test/v1/cloud/agent-runs/${"c".repeat(32)}/stop`);
      expect(t.calls[0].init.method).toBe("POST");
      expect((await t.go("/runs/nope/stop", {})).status).toBe(404);
      expect(t.calls).toHaveLength(1);
    } finally { t.close(); }
  });

  it("lists chats, reads a chat and a run, answers a question", async () => {
    const t = await setup(() => ({ status: 200, body: [] }));
    t.signIn();
    try {
      await t.go("/chats");
      await t.go("/chats/web-abc");
      await t.go(`/runs/${"b".repeat(32)}`);
      await t.go(`/runs/${"b".repeat(32)}/answer`, { answer: "Yes" });
      expect(t.calls.map((c) => c.url.replace("http://memory.test", ""))).toEqual([
        "/v1/cloud/agent-chats?source=web", "/v1/cloud/agent-chats/web-abc",
        `/v1/cloud/agent-runs/${"b".repeat(32)}`, `/v1/cloud/agent-runs/${"b".repeat(32)}/answer`,
      ]);
      // Bad ids never reach memory.
      expect((await t.go("/chats/..%2Fx")).status).toBe(404);
      expect((await t.go("/runs/nope")).status).toBe(404);
      expect((await t.go("/send", { text: "" })).status).toBe(400);
      expect(t.calls).toHaveLength(4);
    } finally { t.close(); }
  });

  it("passes memory's user-facing errors through, hides the rest", async () => {
    let status = 409;
    const t = await setup(() => ({ status, body: { detail: { code: "x", message: "Pen already has an answer for this." } } }));
    t.signIn();
    try {
      const a = await t.go(`/runs/${"c".repeat(32)}/answer`, { answer: "No" });
      expect(a.status).toBe(409);
      expect(await a.json()).toEqual({ error: "Pen already has an answer for this." });
      status = 500;
      const b = await t.go("/chats");
      expect(b.status).toBe(502);
      expect(await b.json()).toEqual({ error: "Couldn't reach Pen. Try again." });
    } finally { t.close(); }
  });

  it("pipes memory's live events through as they arrive", async () => {
    const http = await import("node:http");
    const mem = http.createServer((req, res) => {
      expect(req.headers["x-session-token"]).toBe("r:tok");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"text","text":"Hel"}\n\n');
      setTimeout(() => { res.write('data: {"type":"text","text":"lo"}\n\ndata: {"type":"end"}\n\n'); res.end(); }, 20);
    }).listen(0);
    const memPort = (mem.address() as { port: number }).port;
    const app = express();
    registerChatRoutes(app, { getSessionToken: () => "r:tok", getExternalUserId: () => "u1", getSessionEmail: () => undefined } as never, { memoryBaseUrl: `http://127.0.0.1:${memPort}` });
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const r = await fetch(`http://127.0.0.1:${port}/chat-api/runs/${"d".repeat(32)}/events`);
      expect(r.headers.get("content-type")).toContain("text/event-stream");
      const body = await r.text();
      expect(body.match(/"text":"[^"]+"/g)).toEqual(['"text":"Hel"', '"text":"lo"']);
      expect(body).toContain('"type":"end"');
    } finally { server.close(); mem.close(); }
  });

  it("serves Claude's build card and answers the card's own calls as the visitor", async () => {
    const seen: Array<[string, string, Record<string, unknown>]> = [];
    const app = express();
    registerChatRoutes(app, { getSessionToken: () => "r:tok", getExternalUserId: () => "u1", getSessionEmail: () => undefined } as never, {
      memoryBaseUrl: "http://memory.test",
      cardTool: async (caller, name, args) => { seen.push([caller.sessionToken, name, args]); return { structuredContent: { html: "<p>app</p>" } }; },
    });
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const card = await (await fetch(`http://127.0.0.1:${port}/chat-api/build-card`)).text();
      expect(card).toContain("papr_build_card_status");
      expect(card).toContain("ui/initialize");
      const r = await fetch(`http://127.0.0.1:${port}/chat-api/card-tool`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "papr_card_html", arguments: { namespaceId: "ns1", slug: "crm", view: "app" } }) });
      expect(await r.json()).toEqual({ structuredContent: { html: "<p>app</p>" } });
      expect(seen).toEqual([["r:tok", "papr_card_html", { namespaceId: "ns1", slug: "crm", view: "app" }]]);
    } finally { server.close(); }
  });

  it("card tools: only the card's own calls, only valid app refs", async () => {
    const { runCardTool } = await import("./cloudAppChatRoutes.js");
    const caller = { sessionToken: "t", userId: "u", subject: "web:u" };
    await expect(runCardTool(1, caller, "papr_card_html", { namespaceId: "../x", slug: "a", view: "app" })).rejects.toThrow("Invalid app reference");
    await expect(runCardTool(1, caller, "papr_build_app", { namespaceId: "ns", slug: "a" })).rejects.toThrow("Not available here");
    await expect(runCardTool(1, caller, "papr_api", { namespaceId: "ns", slug: "a", method: "POST", path: "index.html" })).rejects.toThrow("read-only");
  });

  it("writes only from this site: another site gets 403; same-site, server and reads still work", async () => {
    const t = await setup(() => ({ status: 200, body: { runId: "a".repeat(32), chatId: "web-1", status: "running" } }));
    try {
      t.signIn();
      const send = (h: Record<string, string>) => t.go("/send", { text: "hi" }, h);
      expect((await send({ "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await send({ "sec-fetch-site": "same-site" })).status).toBe(403);
      expect((await send({ origin: "https://evil.example" })).status).toBe(403);
      expect(t.calls).toHaveLength(0);
      expect((await send({ "sec-fetch-site": "same-origin" })).status).toBe(200);
      expect((await send({})).status).toBe(200); // not a browser: no cookie to ride
      expect((await t.go("/chats", undefined, { "sec-fetch-site": "cross-site" })).status).toBe(200); // reads: CORS already hides the answer
    } finally { t.close(); }
  });
});
