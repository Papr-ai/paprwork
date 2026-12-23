import { describe, expect, it, vi, afterEach } from "vitest";
import { mcpClientFrom, mcpToolKind, mcpTracker } from "./mcpTelemetry.js";

describe("mcpTelemetry", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("names the calling assistant from its user agent", () => {
    expect(mcpClientFrom("Claude-User/1.0 (+https://anthropic.com)")).toBe("claude");
    expect(mcpClientFrom("openai-mcp/1.0")).toBe("chatgpt");
    expect(mcpClientFrom("python-httpx/0.27")).toBe("other");
    expect(mcpClientFrom(undefined)).toBe("other");
  });

  it("groups tools into families", () => {
    expect(mcpToolKind("leads_open_board")).toBe("app_card");
    expect(mcpToolKind("papr_whoami")).toBe("account");
    expect(mcpToolKind("papr_build_app")).toBe("build");
    expect(mcpToolKind("papr_query_db")).toBe("data");
    expect(mcpToolKind("papr_list_apps")).toBe("papr");
  });

  it("sends a failed tool call with account id, client and outcome, never arguments", async () => {
    process.env.PAPRWORK_TELEMETRY_URL = "https://memory.test";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    mcpTracker("acct123", "claude", "personal").toolCalled("papr_list_apps", false, 41.6);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://memory.test/v1/telemetry/events");
    const ev = JSON.parse(String(init.body)).events[0];
    expect(ev.event_name).toBe("paprwork_mcp_tool_called");
    expect(ev.user_id).toBe("acct123");
    expect(ev.properties).toMatchObject({ mcp_client: "claude", connector: "personal", tool_name: "papr_list_apps", tool_kind: "papr", success: false, duration_ms: 42 });
  });

  it("does not send successful tool calls (counted on the turn summary)", async () => {
    process.env.PAPRWORK_TELEMETRY_URL = "https://memory.test";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    mcpTracker("acct123", "claude", "personal").toolCalled("papr_list_apps", true, 12);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the request correlation but not an app-specific tool name on failure", async () => {
    vi.stubEnv("PAPRWORK_TELEMETRY_URL", "https://memory.test");
    try {
      const post = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 200 }));
      vi.stubGlobal("fetch", post);
      const tracker = mcpTracker("acct-test", "claude", "personal", "test-request");
      tracker.toolCalled("private_board", true, 12);
      tracker.toolCalled("private_board", false, 15);
      await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
      const body = String(post.mock.calls[0][1].body);
      expect(body).not.toContain("private_board");
      expect(JSON.parse(body).events[0].properties).toMatchObject({
        request_id: "test-request", tool_name: "app_card", tool_kind: "app_card", success: false,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("can be turned off", async () => {
    process.env.MCP_TELEMETRY_ENABLED = "false";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mcpTracker("acct123", "chatgpt", "listed").connected();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    delete process.env.MCP_TELEMETRY_ENABLED;
  });
});
