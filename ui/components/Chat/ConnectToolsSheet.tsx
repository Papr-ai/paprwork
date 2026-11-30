/** Connect your tools (paprwork#1179): one-click sign-in for the tools Pen can use. */

import { useEffect } from "react";
import { ServiceLogo } from "../Settings/McpServiceRow";
import { useTabStore } from "../../stores/tabStore";
import type { NewChatHomeModel } from "./NewChatHome";
import type { HomeServer } from "../../utils/newChatHome";

const WAITING = new Set(["awaiting_user", "connecting"]);

function Row({ s, busy, onConnect }: { s: HomeServer; busy: boolean; onConnect: () => void }) {
  const on = s.state === "connected";
  const waiting = WAITING.has(s.state);
  return (
    <div className="nch-row">
      <ServiceLogo server={s} />
      <span className="nch-row__n">{s.name}</span>
      {on ? (
        <span className="nch-row__ok">Connected</span>
      ) : (
        <button type="button" className="nch-cbtn" disabled={busy || waiting} onClick={onConnect}>
          {waiting ? "Finish in browser…" : busy ? "Opening…" : "Connect"}
        </button>
      )}
    </div>
  );
}

export function ConnectToolsSheet({ home, onClose }: { home: NewChatHomeModel; onClose: () => void }) {
  const { tools, pill } = home;
  const all = tools.servers ?? [];
  const waiting = all.filter((s) => WAITING.has(s.state));

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const openAll = () => {
    const { createTab, switchToTab } = useTabStore.getState();
    switchToTab(createTab("settings", "settings", "Settings"));
    window.setTimeout(
      () => window.dispatchEvent(new CustomEvent("papr:open-settings", { detail: { tab: "connections" } })),
      50,
    );
    onClose();
  };

  return (
    <div className="nch-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="nch-sheet" role="dialog" aria-modal="true" aria-label="Connect your tools">
        <div className="nch-sheet__h">
          <h3>Connect your tools</h3>
          <button type="button" className="nch-x" onClick={onClose} aria-label="Close">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <p className="nch-sheet__sub">Approve once in your browser and Pen can read and act in the tool. No API keys.</p>
        {tools.error ? <p className="nch-sheet__err" role="alert">{tools.error}</p> : null}
        {[...pill.connected, ...waiting].length > 0 && (
          <>
            <p className="nch-lab">Connected</p>
            {[...pill.connected, ...waiting].map((s) => (
              <Row key={s.id} s={s} busy={tools.busy === s.id} onConnect={() => void tools.connect(s.id)} />
            ))}
          </>
        )}
        {pill.suggested.length > 0 && (
          <>
            <p className="nch-lab">Popular</p>
            {pill.suggested.slice(0, 6).map((s) => (
              <Row key={s.id} s={s} busy={tools.busy === s.id} onConnect={() => void tools.connect(s.id)} />
            ))}
          </>
        )}
        <div className="nch-sheet__f">
          <button type="button" className="nch-link" onClick={openAll}>
            All connections
          </button>
          <button type="button" className="nch-done" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
