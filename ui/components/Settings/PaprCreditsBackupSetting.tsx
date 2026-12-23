/**
 * Settings — what happens when your Claude/ChatGPT subscription can't take a call.
 *
 *   Ask               chat asks in place ("Continue on Papr credits?"); jobs run and tell you
 *   Use Papr credits  keep going on credits quietly, chat and jobs
 *   Stop              never use credits as a backup; Pen stops and says when the limit resets
 *
 * Same state as the Focus notice and the chat chip's "Don't ask again" (proxyConsent.ts), so this
 * is always the way back from any of them.
 */

import React, { useEffect, useState } from "react";
import { gateway } from "../../src/lib/gateway";
import "./ModelPickerSettings.css";

type Status = "ask" | "allowed" | "blocked";

const OPTIONS: Array<{ status: Status; answer: "ask" | "allow" | "block"; label: string }> = [
  { status: "ask", answer: "ask", label: "Ask" },
  { status: "allowed", answer: "allow", label: "Use Papr credits" },
  { status: "blocked", answer: "block", label: "Stop" },
];

const HINT: Record<Status, string> = {
  ask: "Pen asks in the chat before using Papr credits.",
  allowed: "Pen keeps going on Papr credits. Jobs keep running.",
  blocked: "Pen stops and tells you when the limit resets.",
};

const statusOf = (r: { data?: unknown }): Status | undefined => {
  const s = (r?.data as { status?: unknown } | undefined)?.status;
  return s === "ask" || s === "allowed" || s === "blocked" ? s : undefined;
};

export function PaprCreditsBackupSetting(): React.ReactElement | null {
  const [status, setStatus] = useState<Status | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // Settings can open while the gateway is reconnecting: try a few times before hiding the row.
    const load = (tries: number) => gateway
      .send("notifications:proxy-consent-status", {})
      .then((r) => { const s = statusOf(r); if (!cancelled && s) setStatus(s); })
      .catch(() => { if (!cancelled && tries > 1) window.setTimeout(() => void load(tries - 1), 2000); });
    void load(5);
    return () => { cancelled = true; };
  }, []);

  if (!status) return null;

  const choose = async (o: (typeof OPTIONS)[number]) => {
    if (o.status === status) return;
    const prev = status;
    setStatus(o.status);
    try {
      const s = statusOf(await gateway.send("notifications:proxy-consent", { answer: o.answer }));
      if (s) setStatus(s);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 2000);
    } catch {
      setStatus(prev);
    }
  };

  return (
    <div className="default-chat-model papr-credits-backup">
      <div className="papr-credits-backup__text">
        <span className="default-chat-model__label">
          When Claude or ChatGPT hits a limit
          {saved && (
            <span className="model-picker-settings-card__status model-picker-settings-card__status--saved">Saved</span>
          )}
        </span>
        <span className="papr-credits-backup__hint">{HINT[status]}</span>
      </div>
      <div className="papr-credits-backup__seg" role="radiogroup" aria-label="When Claude or ChatGPT hits a limit">
        {OPTIONS.map((o) => (
          <button
            key={o.status}
            type="button"
            role="radio"
            aria-checked={status === o.status}
            className={status === o.status ? "is-on" : undefined}
            onClick={() => void choose(o)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
