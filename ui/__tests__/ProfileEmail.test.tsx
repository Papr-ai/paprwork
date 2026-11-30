/**
 * Settings › Profile on a text-only account (#1159 flows 5–6): add a verified email, or, when the
 * email already has an account, pick the main account.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const send = vi.hoisted(() => vi.fn());
const fail = vi.hoisted(() => ({ with: null as Error | null }));
vi.mock("../src/lib/gateway", () => ({
  gateway: { send: (type: string, payload: unknown) => (fail.with ? Promise.reject(fail.with) : send(type, payload)) },
}));

import { ProfileEmailField, ProfileEmailNote } from "../components/Settings/ProfileEmail";

describe("ProfileEmail", () => {
  beforeEach(() => { send.mockReset(); fail.with = null; });

  it("note under the card says what's missing and opens the form", () => {
    const onAdd = vi.fn();
    render(<ProfileEmailNote onAdd={onAdd} />);
    expect(screen.getByText(/No email on this account yet/)).toBeTruthy();
    fireEvent.click(screen.getByText("Add email"));
    expect(onAdd).toHaveBeenCalled();
  });

  it("new email: send code, verify, saved on this account", async () => {
    const onChange = vi.fn();
    send.mockImplementation(async (type: string) =>
      type === "account:email-start" ? { success: true, data: { email: "new@example.com" } }
        : { success: true, data: { email: "new@example.com", textOnly: false } });
    render(<ProfileEmailField onChange={onChange} onSwitched={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "new@example.com" } });
    await act(async () => fireEvent.click(screen.getByText("Send code")));
    expect(send).toHaveBeenCalledWith("account:email-start", { email: "new@example.com", switch: false });
    fireEvent.change(screen.getByLabelText("Email code"), { target: { value: "123456" } });
    await act(async () => fireEvent.click(screen.getByText("Verify")));
    expect(send).toHaveBeenLastCalledWith("account:email-verify", { email: "new@example.com", code: "123456", switch: false });
    expect(onChange).toHaveBeenCalledWith({ email: "new@example.com", textOnly: false });
  });

  it("email with its own account: pick it as main, verify, switch", async () => {
    const onSwitched = vi.fn();
    fail.with = Object.assign(new Error("amir@papr.ai already has a Papr account."), {
      data: { code: "email_in_use", other: { email: "amir@papr.ai", since: "2026-03-01" }, me: { phone: "+12065550100", since: "2026-11-14" } },
    });
    render(<ProfileEmailField onChange={vi.fn()} onSwitched={onSwitched} />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "amir@papr.ai" } });
    await act(async () => fireEvent.click(screen.getByText("Send code")));
    expect(screen.getByText(/Which one is your main account/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    fail.with = null;
    send.mockImplementation(async (type: string) =>
      type === "account:email-start" ? { success: true, data: { email: "amir@papr.ai" } }
        : { success: true, data: { email: "amir@papr.ai", switched: true } });
    await act(async () => fireEvent.click(screen.getByText(/Use this one/)));
    expect(send).toHaveBeenCalledWith("account:email-start", { email: "amir@papr.ai", switch: true });
    fireEvent.change(screen.getByLabelText("Email code"), { target: { value: "123456" } });
    await act(async () => fireEvent.click(screen.getByText("Verify and switch")));
    expect(send).toHaveBeenLastCalledWith("account:email-verify", { email: "amir@papr.ai", code: "123456", switch: true });
    expect(onSwitched).toHaveBeenCalledWith("amir@papr.ai");
  });

  it("keep the phone account: choice closes and the email field clears", async () => {
    fail.with = Object.assign(new Error("taken"), { data: { code: "email_in_use", other: { email: "amir@papr.ai" }, me: {} } });
    render(<ProfileEmailField onChange={vi.fn()} onSwitched={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "amir@papr.ai" } });
    await act(async () => fireEvent.click(screen.getByText("Send code")));
    fireEvent.click(screen.getByText(/Keep using this one/));
    expect(screen.queryByText(/Which one is your main account/)).toBeNull();
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("");
  });
});
