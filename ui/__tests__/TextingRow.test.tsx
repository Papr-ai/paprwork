/**
 * Connectors › Texting: connect = verify your number, then you text Pen first (Pen never texts first).
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const send = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/gateway", () => ({ gateway: { send: (t: string, p: unknown) => send(t, p) } }));

import { TextingRow, textPenUrl } from "../components/Settings/TextingRow";
import { qrPath, textPenQrData } from "../components/Settings/TextPenQr";

const PEN = "+14155550100";

describe("TextingRow", () => {
  beforeEach(() => send.mockReset());

  it("not connected: Connect shows the phone field; after verifying you text Pen first", async () => {
    let verified = false;
    send.mockImplementation(async (type: string) => {
      if (type === "account:phone-get") return { success: true, data: { phone: null, verified: false, penLine: PEN } };
      if (type === "account:phone-start") return { success: true, data: { phone: "+14155550142", verified: false } };
      if (type === "account:phone-verify") { verified = true; return { success: true, data: { phone: "+14155550142", verified: true } }; }
      if (type === "account:phone-hello") return { success: true, data: { phone: "+14155550142", verified: true, penLine: PEN } };
      return { success: false, data: { unexpected: type } };
    });
    await act(async () => { render(<TextingRow />); });
    expect(screen.getByText(/Text Pen from your phone/)).toBeTruthy();
    fireEvent.click(screen.getByText("Connect"));

    fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: "415 555 0142" } });
    await act(async () => fireEvent.click(screen.getByText("Send code")));
    fireEvent.change(screen.getByLabelText("Code"), { target: { value: "482193" } });
    await act(async () => fireEvent.click(screen.getByText("Verify")));

    expect(verified).toBe(true);
    expect(send).not.toHaveBeenCalledWith("account:phone-hello", {});
    expect(screen.getByText(/Connected · \+1 \(415\) 555-0142 · Text Pen at \+1 \(415\) 555-0100/)).toBeTruthy();
    expect(screen.getByText(/Scan with your phone's camera/)).toBeTruthy();
    expect(screen.getByLabelText(/QR code: text Hi Pen to \+14155550100/)).toBeTruthy();
  });

  it("already verified in Profile: shows Connected, no code step", async () => {
    send.mockImplementation(async (type: string) =>
      type === "account:phone-get" ? { success: true, data: { phone: "+14155550142", verified: true, penLine: PEN } } : { success: true, data: {} });
    await act(async () => { render(<TextingRow />); });
    expect(screen.getByText(/Connected · \+1 \(415\) 555-0142/)).toBeTruthy();
    expect(screen.queryByText("Connect")).toBeNull();
    const invoke = vi.fn(async () => undefined);
    (window as any).electronAPI = { system: { invoke } };
    expect(screen.queryByText(/Scan with your phone's camera/)).toBeNull();
    fireEvent.click(screen.getByText("Text Pen"));
    expect(screen.getByLabelText(/QR code/)).toBeTruthy();
    fireEvent.click(screen.getByText("Or open Messages on this computer"));
    expect(invoke).toHaveBeenCalledWith("shell.openExternal", "sms:+14155550100&body=Hi%20Pen");
    expect(send).not.toHaveBeenCalledWith("account:phone-hello", {});
    delete (window as any).electronAPI;
  });

  it("Not now closes the form without saving", async () => {
    send.mockImplementation(async () => ({ success: true, data: { phone: null, verified: false } }));
    await act(async () => { render(<TextingRow />); });
    fireEvent.click(screen.getByText("Connect"));
    expect(screen.getByLabelText(/Phone/)).toBeTruthy();
    fireEvent.click(screen.getByText("Not now"));
    expect(screen.queryByLabelText(/Phone/)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("textPenUrl prefills the first text", () => {
    expect(textPenUrl(PEN)).toBe("sms:+14155550100&body=Hi%20Pen");
  });

  it("QR holds an SMSTO with the number and first text", () => {
    expect(textPenQrData(PEN)).toBe("SMSTO:+14155550100:Hi Pen");
    const { size, d } = qrPath(textPenQrData(PEN));
    expect(size).toBeGreaterThan(20);
    expect(d.length).toBeGreaterThan(100);
  });
});
