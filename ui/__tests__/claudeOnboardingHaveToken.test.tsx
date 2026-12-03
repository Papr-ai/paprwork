/**
 * Windows: the PowerShell launch can stay pending while the token is already
 * on screen, which left users stuck on "Waiting for you to finish in
 * PowerShell…". "I have my token" must get them to the paste field (#1325).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ClaudeOnboardingStepper } from "../components/Auth/ClaudeOnboardingStepper";

vi.mock("../lib/oauthProviderTelemetry", () => ({ trackOAuthProviderStep: vi.fn() }));

function setPlatform(value: string) {
  Object.defineProperty(window.navigator, "platform", { value, configurable: true });
}

function mockElectron() {
  let resolveTerminal: (v: unknown) => void = () => {};
  const claude = {
    onboardingRunCheck: vi.fn().mockResolvedValue({
      connected: false,
      okMessage: "Found Claude Code on your PATH.",
      skipInstallStep: true,
    }),
    onboardingInstallCli: vi.fn(),
    getSetupTokenShellCommand: vi.fn().mockResolvedValue({ success: true, command: "claude setup-token" }),
    // Never resolves on its own: the stuck PowerShell launch.
    openSetupTokenTerminal: vi.fn(() => new Promise((r) => { resolveTerminal = r; })),
    trySyncFromStorage: vi.fn().mockResolvedValue({ success: false, reason: "not_found" }),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    oauth: { claude, pasteToken: vi.fn() },
  };
  return { claude, resolveTerminal: (v: unknown) => resolveTerminal(v) };
}

async function reachSignInWaiting() {
  render(<ClaudeOnboardingStepper oauthSource="onboarding" onConnected={vi.fn()} onPickDifferent={vi.fn()} />);
  await act(async () => { fireEvent.click(screen.getByText("Run check")); });
  await act(async () => { fireEvent.click(screen.getByText(/Open .* and run it/)); });
}

describe("Claude onboarding: I have my token", () => {
  afterEach(() => { vi.clearAllMocks(); });

  it("Windows: moves from waiting on PowerShell to the paste field, and a late launch result does not pull it back", async () => {
    setPlatform("Win32");
    const { resolveTerminal } = mockElectron();
    await reachSignInWaiting();

    expect(screen.getByText(/Waiting for you to finish in PowerShell/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText("I have my token")); });

    expect(screen.queryByText(/Waiting for you to finish in PowerShell/)).toBeNull();
    expect(screen.getByPlaceholderText(/Paste sk-ant-oat01/)).toBeTruthy();

    await act(async () => { resolveTerminal({ success: true, command: "claude setup-token" }); });
    expect(screen.getByPlaceholderText(/Paste sk-ant-oat01/)).toBeTruthy();
    expect(screen.queryByText(/I finished sign-in — paste token/)).toBeNull();
  });

  it("Mac: no extra button while waiting", async () => {
    setPlatform("MacIntel");
    mockElectron();
    await reachSignInWaiting();
    expect(screen.getByText(/Waiting for you to finish in Terminal/)).toBeTruthy();
    expect(screen.queryByText("I have my token")).toBeNull();
  });
});
