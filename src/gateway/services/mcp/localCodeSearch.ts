/**
 * Local MCP endpoint for coding agents outside Papr Work (Claude Code, Cursor, Codex): POST /mcp/local on the desktop
 * gateway, loopback only. One tool, code_search: the same on-device papr-embed-code + Jev search Pen uses
 * (core/tools/codeEmbed/codeSearchApi.ts) over any repo or folder the user allowed in Papr Work.
 *   claude mcp add --transport http papr-code http://127.0.0.1:<gateway port>/mcp/local
 * Stateless, read-only, nothing leaves the Mac except the Jev rerank snippets (same as in-app greps).
 * PAPR_MCP_LOCAL=0 turns it off.
 */
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { codeSearch, codeSearchText } from "../../../core/tools/codeEmbed/codeSearchApi.js";
import { isLoopbackRequest } from "../../utils/isLoopbackRequest.js";

export const CODE_SEARCH_DESCRIPTION =
  "Find the files (or, for note/doc folders, the passages) that answer a question, by meaning, in a repo or folder the user " +
  "allowed in Papr Work. Ranked by papr-embed-code and Jev. Use it when grep by exact name would miss (you know what the " +
  "code does, not what it is called). Then read the top files. Returns a note if the path is not indexed yet.";

export const codeSearchSchema = z.object({
  path: z.string().min(1).describe("Absolute path of the repo or folder to search (or any path inside it)"),
  query: z.string().min(3).describe("What you are looking for, in plain words (\"where retired Groq models fall back to OpenAI\")"),
  limit: z.number().int().min(1).max(20).optional().describe("Max files (default 8)"),
});

export function registerLocalCodeSearch(server: McpServer, search: typeof codeSearch = codeSearch): void {
  server.registerTool(
    "code_search",
    { title: "Code search (on-device)", description: CODE_SEARCH_DESCRIPTION, inputSchema: codeSearchSchema, annotations: { readOnlyHint: true, openWorldHint: false } },
    async (args) => {
      const r = await search(codeSearchSchema.parse(args));
      return { content: [{ type: "text" as const, text: codeSearchText(r) }], structuredContent: { ...r } };
    },
  );
}

export function buildLocalMcpServer(): McpServer {
  const server = new McpServer({ name: "papr-code-search", version: "1.0.0" });
  registerLocalCodeSearch(server);
  return server;
}

export function registerLocalMcpRoutes(app: Express): void {
  if (process.env.PAPR_MCP_LOCAL === "0") return;
  app.post("/mcp/local", async (req: Request, res: Response) => {
    if (!isLoopbackRequest(req)) return void res.status(403).json({ error: "localhost only" });
    const handler = createMcpHandler(() => buildLocalMcpServer());
    res.on("close", () => void handler.close());
    await toNodeHandler(handler)(req, res, req.body);
  });
  app.post("/api/code-search", async (req: Request, res: Response) => {
    if (!isLoopbackRequest(req)) return void res.status(403).json({ error: "localhost only" });
    const p = codeSearchSchema.safeParse(req.body);
    if (!p.success) return void res.status(400).json({ error: p.error.issues[0]?.message ?? "bad request" });
    res.json(await codeSearch(p.data));
  });
}
