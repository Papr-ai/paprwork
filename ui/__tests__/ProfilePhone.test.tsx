/**
 * Settings › Profile › Edit profile: add a phone with a texted code.
 * Nothing is saved until the code is verified; server errors show as-is.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const send = vi.hoisted(() => vi.fn());
// A rejected vi.fn result is reported as a test error even when handled, so failures skip the spy.
const fail = vi.hoisted(() => ({ with: null as Error | null }));
vi.mock("../src/lib/gateway", () => ({
  gateway: { send: (type: string, payload: unknown) => (fail.with ? Promise.reject(fail.with) : send(type, payload)) },
}));

import { ProfilePhoneField, ProfilePhoneLine, formatPhone } from "../components/Settings/ProfilePhone";

const EMPTY = { phone: null, verified: false };

describe("ProfilePhone", () => {
  beforeEach(() => { send.mockReset(); fail.with = null; });

  it("formats US numbers and leaves others in E.164", () => {
    expect(formatPhone("+14155550142")).toBe("+1 (415) 555-0142");
    expect(formatPhone("+442079460958")).toBe("+442079460958");
  });

  it("card shows Add phone number until a number is verified", () => {
    const onAdd = vi.fn();
    const { rerender } = render(<ProfilePhoneLine phone={EMPTY} onAdd={onAdd} />);
    fireEvent.click(screen.getByText("Add phone number"));
    expect(onAdd).toHaveBeenCalled();
    rerender(<ProfilePhoneLine phone={{ phone: "+14155550142", verified: true }} onAdd={onAdd} />);
    expect(screen.getByText("+1 (415) 555-0142")).toBeTruthy();
  });

  it("send code, enter it, verify: saves and reports the verified number", async () => {
    const onChange = vi.fn();
    send.mockImplementation(async (type: string) =>
      type === "account:phone-start"
        ? { success: true, data: { phone: "+14155550142", verified: false } }
        : { success: true, data: { phone: "+14155550142", verified: true } });
    render(<ProfilePhoneField phone={EMPTY} onChange={onChange} />);

    fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: "415 555 0142" } });
    await act(async () => fireEvent.click(screen.getByText("Send code")));
    expect(send).toHaveBeenCalledWith("account:phone-start", { phone: "415 555 0142", move: false });
    expect(screen.getByText(/sent to \+1 \(415\) 555-0142/)).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();

    const verify = screen.getByText("Verify") as HTMLButtonElement;
    expect(verify.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "48-2193" } });
    await act(async () => fireEvent.click(verify));
    expect(send).toHaveBeenLastCalledWith("account:phone-verify", { phone: "+14155550142", code: "482193", move: false });
    expect(onChange).toHaveBeenCalledWith({ phone: "+14155550142", verified: true });
  });

  it("shows the server's message when the number is on another account", async () => {
    fail.with = new Error("This number is on another Papr account (a•••@gmail.com).");
    render(<ProfilePhoneField phone={EMPTY} onChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: "+14155550142" } });
    await act(async () => fireEvent.click(screen.getByText("Send code")));
    expect(screen.getByRole("alert").textContent).toContain("a•••@gmail.com");
    expect(screen.queryByLabelText("Code")).toBeNull();
  });

  it("number on a text-only account: Move it here sends a code with move, verify moves it", async () => {
    const onChange = vi.fn();
    const taken = Object.assign(new Error("This number is on a text-only Papr account, made when you texted Pen."),
      { data: { code: "phone_in_use", textOnly: true } });
    fail.with = taken;
    render(<ProfilePhoneField phone={EMPTY} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: "+12068772667" } });
    await act(async () => fireEvent.click(screen.getByText("Send code")));
    expect(screen.getByRole("alert").textContent).toContain("text-only");

    fail.with = null;
    send.mockImplementation(async (type: string) =>
      type === "account:phone-start"
        ? { success: true, data: { phone: "+12068772667", verified: false } }
        : { success: true, data: { phone: "+12068772667", verified: true, moved: true } });
    await act(async () => fireEvent.click(screen.getByText("Move it here")));
    expect(send).toHaveBeenCalledWith("account:phone-start", { phone: "+12068772667", move: true });
    expect(screen.getByText(/to move it here/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "482193" } });
    await act(async () => fireEvent.click(screen.getByText("Verify")));
    expect(send).toHaveBeenLastCalledWith("account:phone-verify", { phone: "+12068772667", code: "482193", move: true });
    expect(onChange).toHaveBeenCalled();
    expect(screen.getByText(/Moved here/)).toBeTruthy();
  });

  it("a verified number shows Verified and can be removed", async () => {
    const onChange = vi.fn();
    send.mockResolvedValue({ success: true, data: EMPTY });
    render(<ProfilePhoneField phone={{ phone: "+14155550142", verified: true }} onChange={onChange} />);
    expect(screen.getByText("Verified")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByText("Remove")));
    expect(send).toHaveBeenCalledWith("account:phone-remove", {});
    expect(onChange).toHaveBeenCalledWith(EMPTY);
  });
});
