/**
 * Connectors › Texting: text Pen from your phone.
 * Not connected → Connect opens the same Phone field as Profile (number → code → Verify),
 * then Pen texts first so the thread is already on the phone. Connected = a verified number.
 */
import { useState } from "react";
import { gateway } from "../../src/lib/gateway";
import { RowButton, ServiceRow } from "./McpServiceRow";
import { ProfilePhoneField, formatPhone, useAccountPhone, type AccountPhone } from "./ProfilePhone";

const TEXTING = { name: "Texting", url: "" };

export function TextingRow() {
  const phone = useAccountPhone(true);
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const line = phone.penLine ? formatPhone(phone.penLine) : null;

  const textMe = async () => {
    setBusy(true);
    setNote(null);
    try {
      await gateway.send("account:phone-hello", {});
      setNote(`Pen just texted ${phone.phone ? formatPhone(phone.phone) : "you"}. Reply there anytime.`);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const verified = (p: AccountPhone) => {
    phone.set({ ...p, penLine: p.penLine ?? phone.penLine });
    if (p.verified) {
      setOpen(false);
      void textMe();
    }
  };

  if (phone.verified && phone.phone && !open) {
    return (
      <ServiceRow
        server={TEXTING}
        tone="ok"
        status={`Connected · ${formatPhone(phone.phone)}${line ? ` · Text Pen at ${line}` : ""}`}
        footer={note ? <span className="texting-row__note">{note}</span> : undefined}
        action={<RowButton disabled={busy} onClick={() => void textMe()}>{busy ? "Sending…" : "Text me"}</RowButton>}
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
      ) : note ? <span className="texting-row__note">{note}</span> : undefined}
      action={open
        ? <RowButton onClick={() => setOpen(false)}>Not now</RowButton>
        : <RowButton primary onClick={() => setOpen(true)}>Connect</RowButton>}
    />
  );
}
