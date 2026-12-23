/**
 * Settings on apps.papr.ai: the web gateway answers like the desktop one, and the page shows only
 * the web tabs, with the desktop components for the ones that are live.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { gateway } from "../web/settings/webGateway";
import { installWebElectronApi } from "../web/settings/webElectronApi";
import { WebSettings } from "../web/settings/WebSettings";

vi.mock("../components/Settings/ProfileTab", () => ({ ProfileTab: () => <div>profile-tab</div> }));
vi.mock("../components/Settings/BrandTab", () => ({ BrandTab: () => <div>brand-tab</div> }));

const answer = (body: unknown, status = 200) =>
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status }));
afterEach(() => { vi.restoreAllMocks(); window.location.hash = ""; });

describe("web gateway", () => {
  it("sends the message to /settings-api/rpc and resolves like the desktop client", async () => {
    const f = answer({ success: true, data: { phone: null } });
    const r = await gateway.send("account:phone-get", {});
    expect(r).toMatchObject({ success: true, data: { phone: null } });
    expect(f.mock.calls[0][0]).toBe("/settings-api/rpc");
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ type: "account:phone-get", payload: {} });
  });

  it("rejects with the structured details on .data", async () => {
    answer({ success: false, error: "That number is on another account.", data: { code: "phone_in_use" } });
    await expect(gateway.send("account:phone-verify", {})).rejects.toMatchObject({
      message: "That number is on another account.", data: { code: "phone_in_use" } });
  });

  it("desktop-only writes are accepted without a request", async () => {
    const f = answer({});
    await expect(gateway.send("settings:save-profile", { name: "A" })).resolves.toMatchObject({ success: true });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("web electronAPI", () => {
  it("profile comes from the server; anything unwired says to use the desktop", async () => {
    answer({ success: true, data: { success: true, profile: { userId: "u1", email: "a@b.c" } } });
    installWebElectronApi();
    const papr = (window as unknown as { electronAPI: { papr: Record<string, (...a: unknown[]) => unknown> } }).electronAPI.papr;
    await expect(papr.checkLoginStatus()).resolves.toMatchObject({ isLoggedIn: true, email: "a@b.c" });
    await expect(papr.listWorkspaceMembers()).resolves.toMatchObject({ success: false });
    expect(() => papr.onLoginSuccess(() => {})).not.toThrow();
  });
});

describe("web Settings page", () => {
  it("shows the six web tabs and the live tab's desktop component", () => {
    render(<WebSettings />);
    for (const label of ["Profile", "AI Models", "Connectors & API Keys", "Team", "Brand", "Billing"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.queryByText("Cloud Sync")).toBeNull();
    expect(screen.getByText("profile-tab")).toBeTruthy();
  });

  it("every web tab is live: AI Models shows the provider keys page, not the desktop pointer", () => {
    window.location.hash = "models";
    render(<WebSettings />);
    expect(screen.getByText(/Your own AI provider keys/)).toBeTruthy();
    expect(screen.queryByText(/coming to the web soon/)).toBeNull();
  });
});
