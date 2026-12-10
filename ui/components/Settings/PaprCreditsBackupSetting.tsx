/**
 * Settings — Papr credits as a backup when your Claude/ChatGPT subscription can't take a call.
 *
 * Same answer as the Focus notice (proxyConsent.ts): on = keep going on Papr credits quietly,
 * off = stop and say so. Until you choose, Pen asks the first time it happens. This is the
 * way back after "Don't use credits", so the choice is never one-way.
 */

import React, { useEffect, useState } from "react";
import { gateway } from "../../src/lib/gateway";
import { Toggle } from "./Toggle";
import "./ModelPickerSettings.css";

type Status = "ask" | "allowed" | "blocked";

const HINT: Record<Status, string> = {
  allowed: "When Claude or ChatGPT hits a limit, Pen keeps going on Papr credits.",
  blocked: "Off. When Claude or ChatGPT hits a limit, Pen stops and tells you.",
  ask: "Pen asks you the first time Claude or ChatGPT hits a limit.",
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

  const choose = async (on: boolean) => {
    const prev = status;
    setStatus(on ? "allowed" : "blocked");
    try {
      const s = statusOf(await gateway.send("notifications:proxy-consent", { answer: on ? "allow" : "block" }));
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
          Papr credits as a backup
          {saved && (
            <span className="model-picker-settings-card__status model-picker-settings-card__status--saved">Saved</span>
          )}
        </span>
        <span className="papr-credits-backup__hint">{HINT[status]}</span>
      </div>
      <Toggle checked={status === "allowed"} onChange={(on) => void choose(on)} ariaLabel="Use Papr credits as a backup" />
    </div>
  );
}
