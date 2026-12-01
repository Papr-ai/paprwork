/**
 * Connectors › Texting: text Pen from your phone.
 * Not connected → Connect opens the same Phone field as Profile (number → code → Verify).
 * Then YOU text Pen first: "Text Pen" opens Messages with "Hi Pen" to your Pen line. iMessage lines
 * can only reply to people who texted them, and a thread you start never lands in spam.
 * Connected = a verified number.
 */
import { useState } from "react";
import { RowButton, ServiceRow } from "./McpServiceRow";
import { ProfilePhoneField, formatPhone, useAccountPhone, type AccountPhone } from "./ProfilePhone";

const TEXTING = { name: "Texting", url: "" };
const HELLO = "Hi Pen";

/** sms: link that opens Messages to Pen's line with the first text typed in. */
export function textPenUrl(line: string): string {
  return `sms:${line}&body=${encodeURIComponent(HELLO)}`;
}

function openUrl(url: string) {
  const api = (window as unknown as { electronAPI?: { system?: { invoke: (c: string, u: string) => Promise<unknown> } } }).electronAPI;
  if (api?.system) void api.system.invoke("shell.openExternal", url);
  else window.open(url, "_blank");
}

export function TextingRow() {
  const phone = useAccountPhone(true);
  const [open, setOpen] = useState(false);
  const [justVerified, setJustVerified] = useState(false);
  const line = phone.penLine ? formatPhone(phone.penLine) : null;

  const verified = (p: AccountPhone) => {
    phone.set({ ...p, penLine: p.penLine ?? phone.penLine });
    if (p.verified) {
      setOpen(false);
      setJustVerified(true);
    }
  };

  if (phone.verified && phone.phone && !open) {
    const hint = line
      ? `${justVerified ? "Last step: " : ""}text "${HELLO}" to ${line} from ${formatPhone(phone.phone)}. Pen replies there.`
      : null;
    return (
      <ServiceRow
        server={TEXTING}
        tone="ok"
        status={`Connected · ${formatPhone(phone.phone)}${line ? ` · Text Pen at ${line}` : ""}`}
        footer={hint ? <span className="texting-row__note">{hint}</span> : undefined}
        action={phone.penLine
          ? <RowButton primary={justVerified} onClick={() => openUrl(textPenUrl(phone.penLine!))}>Text Pen</RowButton>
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
