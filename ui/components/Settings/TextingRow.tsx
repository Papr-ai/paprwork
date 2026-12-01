/**
 * Connectors › Texting: text Pen from your phone.
 * Not connected → Connect opens the same Phone field as Profile (number → code → Verify).
 * Then YOU text Pen first (iMessage lines can only reply to people who texted them):
 * a QR code to scan with your phone, plus "Open Messages" for a computer that has Messages.
 * Connected = a verified number.
 */
import { useState } from "react";
import { RowButton, ServiceRow } from "./McpServiceRow";
import { ProfilePhoneField, formatPhone, useAccountPhone, type AccountPhone } from "./ProfilePhone";
import { HELLO, TextPenQr, textPenUrl } from "./TextPenQr";

export { textPenUrl };

const TEXTING = { name: "Texting", url: "" };

function openUrl(url: string) {
  const api = (window as unknown as { electronAPI?: { system?: { invoke: (c: string, u: string) => Promise<unknown> } } }).electronAPI;
  if (api?.system) void api.system.invoke("shell.openExternal", url);
  else window.open(url, "_blank");
}

export function TextingRow() {
  const phone = useAccountPhone(true);
  const [open, setOpen] = useState(false);
  const [qr, setQr] = useState(false);
  const line = phone.penLine ? formatPhone(phone.penLine) : null;

  const verified = (p: AccountPhone) => {
    phone.set({ ...p, penLine: p.penLine ?? phone.penLine });
    if (p.verified) {
      setOpen(false);
      setQr(true);
    }
  };

  if (phone.verified && phone.phone && !open) {
    const panel = qr && phone.penLine ? (
      <div className="texting-row__start" onClick={(e) => e.stopPropagation()}>
        <TextPenQr line={phone.penLine} />
        <div className="texting-row__steps">
          <strong>Scan with your phone's camera</strong>
          <span>It opens Messages with "{HELLO}" to {line}. Send it from {formatPhone(phone.phone)} and Pen replies there.</span>
          <button type="button" className="texting-row__link" onClick={() => openUrl(textPenUrl(phone.penLine!))}>
            Or open Messages on this computer
          </button>
        </div>
      </div>
    ) : undefined;
    return (
      <ServiceRow
        server={TEXTING}
        tone="ok"
        status={`Connected · ${formatPhone(phone.phone)}${line ? ` · Text Pen at ${line}` : ""}`}
        footer={panel}
        action={phone.penLine
          ? <RowButton primary={!qr} onClick={() => setQr(!qr)}>{qr ? "Done" : "Text Pen"}</RowButton>
          : undefined}
      />
    );
  }

  return (
    <ServiceRow
      server={TEXTING}
      status="Text Pen from your phone. Add your number so Pen knows texts are from you."
      footer={open ? (
        <div className="texting-row__form" onClick={(e) => e.stopPropagation()}>
          <ProfilePhoneField phone={phone} onChange={verified} />
        </div>
      ) : undefined}
      action={open
        ? <RowButton onClick={() => setOpen(false)}>Not now</RowButton>
        : <RowButton primary onClick={() => setOpen(true)}>Connect</RowButton>}
    />
  );
}
