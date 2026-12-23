/**
 * Claude / ChatGPT connector events, sent from the cloud app host.
 * Identity is the caller's Papr account (no email or name), so PostHog joins them to the
 * same person as their desktop events. Counts and labels only: tool arguments are never sent.
 */
import { TelemetryClient } from "../../../core/telemetry/TelemetryClient.js";
import { TelemetryEvents } from "../../../core/telemetry/events.js";

export type McpClientName = "claude" | "chatgpt" | "other";

/** Which assistant is calling, from its User-Agent (MCP is stateless here, so clientInfo isn't kept). */
export function mcpClientFrom(userAgent: string | undefined): McpClientName {
  const ua = (userAgent ?? "").toLowerCase();
  if (ua.includes("claude") || ua.includes("anthropic")) return "claude";
  if (ua.includes("openai") || ua.includes("chatgpt")) return "chatgpt";
  return "other";
}

/** Tool family for grouping in PostHog: per-app card tools vs Papr's own tools. */
export function mcpToolKind(tool: string): string {
  if (!tool.startsWith("papr_")) return "app_card";
  if (/^papr_(whoami|usage|credits|plan|account)/.test(tool)) return "account";
  if (/^papr_(build|create|edit|publish)/.test(tool)) return "build";
  if (/^papr_(query|db|data|run|job)/.test(tool)) return "data";
  return "papr";
}

function memoryBase(): string | undefined {
  return process.env.PAPRWORK_TELEMETRY_URL ?? process.env.PAPR_MEMORY_SERVER_URL ?? undefined;
}

let installed = false;
function clientFor(userId: string): TelemetryClient {
  // TelemetryClient reads its base URL from PAPRWORK_TELEMETRY_URL: point it at this host's memory server.
  if (!installed) {
    installed = true;
    const base = memoryBase();
    if (base && process.env.PAPRWORK_TELEMETRY_URL === undefined) process.env.PAPRWORK_TELEMETRY_URL = base;
  }
  return new TelemetryClient({
    // The host has no user setting; MCP_TELEMETRY_ENABLED=false (checked in send) turns it off.
    getEffectiveEnabled: () => true,
    getAnonymousInstallId: () => "cloud-app-host",
    getPaprUserId: () => userId,
    // Production host → prod PostHog project; the dev host's events go to the dev project.
    getIsPackaged: () => !/development|staging|localhost/.test(`${process.env.K_SERVICE ?? ""} ${memoryBase() ?? ""}`),
    appVersion: process.env.PAPRWORK_APP_VERSION?.trim() || "cloud",
  });
}

export interface McpTracker {
  connected(): void;
  toolCalled(tool: string, ok: boolean, ms: number): void;
}

const mcpConnectedSeen = new Set<string>();

export function mcpTracker(userId: string, client: McpClientName, connector: string, requestId?: string): McpTracker {
  const send = (event: string, props: Record<string, unknown>) => {
    if (process.env.MCP_TELEMETRY_ENABLED === "false") return;
    try {
      clientFor(userId).trackFireAndForget(event, { surface: "mcp", mcp_client: client, connector, ...(requestId ? { request_id: requestId } : {}), ...props });
    } catch {
      /* telemetry never breaks a tool call */
    }
  };
  const connectKey = `${userId}|${client}|${connector}`;
  return {
    // Clients reconnect constantly; one connect per user/client/connector per process.
    connected: () => {
      if (mcpConnectedSeen.has(connectKey)) return;
      if (mcpConnectedSeen.size > 10_000) mcpConnectedSeen.clear();
      mcpConnectedSeen.add(connectKey);
      send(TelemetryEvents.MCP_CONNECTED, {});
    },
    // Failures only: per-call success events were ~70K/month for 5 people.
    toolCalled: (tool, ok, ms) => {
      if (ok) return;
      const kind = mcpToolKind(tool);
      send(TelemetryEvents.MCP_TOOL_CALLED, {
        tool_name: kind === "app_card" ? "app_card" : tool,
        tool_kind: kind, success: false, duration_ms: Math.round(ms),
      });
    },
  };
}
