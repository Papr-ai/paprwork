/**
 * Settings › Profile: Where you're logged in. This device first; its Log out is the app's normal sign-out.
 * Other devices can be logged out one by one, or all at once from the header (confirm says AI apps reconnect).
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const send = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/gateway", () => ({ gateway: { send: (t: string, p: unknown) => send(t, p) } }));

import { ProfileSessions, thisAppLabel } from "../components/Settings/ProfileSessions";

const rows = [
  { id: "s1", label: "Papr for Mac", kind: "desktop", location: "Sacramento, CA", createdAt: "2026-12-15T10:00:00Z", lastActiveAt: "2026-12-15T19:00:00Z", current: true },
  { id: "s2", label: "Chrome on Mac · apps.papr.ai", kind: "web", location: null, createdAt: "2026-12-14T10:00:00Z", lastActiveAt: "2026-12-14T10:00:00Z", current: false },
  { id: "s3", label: "AI app connection (Claude, ChatGPT…)", kind: "mcp", location: null, createdAt: "2026-12-13T10:00:00Z", lastActiveAt: "2026-12-13T10:00:00Z", current: false },
];

async function mount(list = rows, onLogout?: () => void) {
  let current = [...list];
  send.mockImplementation(async (type: string, p: { id?: string }) => {
    if (type === "account:sessions-list") return { success: true, data: { sessions: current } };
    if (type === "account:sessions-end") { current = current.filter((s) => s.id !== p.id); return { success: true, data: { ended: 1 } }; }
    if (type === "account:sessions-others") { current = current.filter((s) => s.current); return { success: true, data: { ended: 2 } }; }
    return { success: false, error: "?" };
  });
  await act(async () => { render(<ProfileSessions isLoggedIn onLogout={onLogout} />); });
}

describe("ProfileSessions", () => {
  beforeEach(() => { send.mockReset(); vi.spyOn(window, "confirm").mockReturnValue(true); });

  it("this device's Log out is the normal sign-out, with no extra confirm", async () => {
    const onLogout = vi.fn();
    await mount(rows, onLogout);
    expect(screen.getAllByText("Log out")).toHaveLength(3);
    (window.confirm as unknown as ReturnType<typeof vi.fn>).mockClear();
    fireEvent.click(screen.getAllByText("Log out")[0]);
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(window.confirm).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith("account:sessions-end", expect.anything());
  });

  it("Log out everywhere else sits in the section header", async () => {
    await mount();
    const header = screen.getByText("Where you're logged in").parentElement!;
    expect(header.textContent).toContain("Log out everywhere else");
  });

  it("lists this device first with city, and no Log out on it without onLogout", async () => {
    await mount();
    expect(screen.getByText("Where you're logged in")).toBeTruthy();
    expect(screen.getByText(/This device/)).toBeTruthy();
    expect(screen.getByText(/Sacramento, CA · Signed in/)).toBeTruthy();
    expect(screen.getAllByText("Log out")).toHaveLength(2);
  });

  it("logs out one device after confirming", async () => {
    await mount();
    await act(async () => { fireEvent.click(screen.getAllByText("Log out")[0]); });
    expect(send).toHaveBeenCalledWith("account:sessions-end", { id: "s2" });
    expect(screen.queryByText(/Chrome on Mac/)).toBeNull();
  });

  it("does nothing when the confirm is cancelled", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    await mount();
    await act(async () => { fireEvent.click(screen.getAllByText("Log out")[0]); });
    expect(send).not.toHaveBeenCalledWith("account:sessions-end", expect.anything());
  });

  it("log out everywhere else warns about AI apps and keeps this device", async () => {
    await mount();
    await act(async () => { fireEvent.click(screen.getByText("Log out everywhere else")); });
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("Claude"));
    expect(send).toHaveBeenCalledWith("account:sessions-others", {});
    expect(screen.getByText(/This device/)).toBeTruthy();
    expect(screen.queryByText("Log out everywhere else")).toBeNull();
  });

  it("only this device: no everywhere-else button", async () => {
    await mount([rows[0]]);
    expect(screen.queryByText("Log out everywhere else")).toBeNull();
  });

  it("load failure shows a retry", async () => {
    send.mockResolvedValue({ success: false, error: "boom" });
    await act(async () => { render(<ProfileSessions isLoggedIn />); });
    expect(screen.getByText(/Couldn't load your devices/)).toBeTruthy();
    expect(screen.getByText("Try again")).toBeTruthy();
  });

  it("server without this feature yet: section stays hidden", async () => {
    send.mockResolvedValue({ success: false, error: "n/a", data: { code: "unavailable" } });
    const { container } = await act(async () => render(<ProfileSessions isLoggedIn />));
    expect(container.textContent).toBe("");
  });

  it("this device is named by the app; other devices show only when they signed in", async () => {
    await mount([{ ...rows[0], label: "Earlier sign-in (device unknown)" }, ...rows.slice(1)]);
    expect(screen.getByText(thisAppLabel())).toBeTruthy();
    expect(screen.queryByText(/Earlier sign-in/)).toBeNull();
    expect(screen.queryByText(/Active (today|yesterday|[0-9]+ days)/)).toBeNull();
    expect(screen.getByText(/Active now/)).toBeTruthy();
  });

  it("server without this feature yet: Log out for this device still shows", async () => {
    send.mockResolvedValue({ success: false, data: { code: "unavailable" } });
    const onLogout = vi.fn();
    await act(async () => { render(<ProfileSessions isLoggedIn onLogout={onLogout} />); });
    expect(screen.queryByText("Where you're logged in")).toBeNull();
    fireEvent.click(screen.getByText("Log out"));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it("list failed to load: this device can still log out", async () => {
    send.mockResolvedValue({ success: false, error: "boom" });
    const onLogout = vi.fn();
    await act(async () => { render(<ProfileSessions isLoggedIn onLogout={onLogout} />); });
    fireEvent.click(screen.getByText("Log out"));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });
});
