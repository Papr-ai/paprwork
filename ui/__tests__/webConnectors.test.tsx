/** apps.papr.ai Settings › Connectors: shows existing sign-ins, connects in a popup, disconnects. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WebConnectors, type WebConnector } from "../web/settings/WebConnectors";

const svc = (id: string, name: string, state: WebConnector["state"] = "disconnected", extra: Partial<WebConnector> = {}): WebConnector =>
  ({ id, name, url: `https://mcp.${id}.com/mcp`, state, shared: false, needsSetup: false, ...extra });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
afterEach(() => vi.restoreAllMocks());

describe("WebConnectors", () => {
  it("lists sign-ins made earlier under Connected", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(json({ servers: [svc("linear", "Linear", "connected"), svc("notion", "Notion", "connected", { shared: true }), svc("asana", "Asana")] }));
    render(<WebConnectors />);
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.getByText(/works on all your devices/)).toBeTruthy();
    expect(screen.getByText(/Shared with you/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Disconnect" })).toHaveLength(1);
  });

  it("opens the sign-in in a popup and refreshes when it completes", async () => {
    const popup = { location: { href: "" }, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    let connected = false;
    const f = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith("/linear/connect")) return json({ sessionId: "abc123", authorizeUrl: "https://linear.app/oauth?x" });
      if (u.includes("/sessions/")) { connected = true; return json({ status: "completed" }); }
      return json({ servers: [svc("linear", "Linear", connected ? "connected" : "disconnected")] });
    });
    render(<WebConnectors />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    await waitFor(() => expect(popup.location.href).toBe("https://linear.app/oauth?x"));
    await waitFor(() => expect(screen.getByText(/works on all your devices/)).toBeTruthy(), { timeout: 4000 });
    expect(f.mock.calls.some(([u, i]) => String(u).endsWith("/linear/connect") && (i as RequestInit).method === "POST")).toBe(true);
  });
});
