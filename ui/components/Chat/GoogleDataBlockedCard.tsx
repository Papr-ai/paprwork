/**
 * Shown when a Gmail/Drive tool was refused because the chat's model may train
 * on the data (Google API Limited Use). One line, one fix link, one Recheck.
 */
import { useState } from "react";
import "./GoogleDataBlockedCard.css";

export interface GoogleDataBlockedData {
  type: "google_data_blocked";
  account?: "claude" | "chatgpt";
  reason: "training_on" | "cant_check" | "route";
  fixUrl?: string;
  fixLabel?: string;
  needsSignIn?: boolean;
  text: string;
}

const GMAIL_DRIVE_TOOL = /^(gmail|googledrive)__/;

export function parseGoogleDataBlocked(toolName: string, result: unknown): GoogleDataBlockedData | null {
  if (!GMAIL_DRIVE_TOOL.test(toolName) || result == null) return null;
  try {
    const parsed = typeof result === "string" ? JSON.parse(result) : result;
    const data = (parsed as { data?: unknown })?.data ?? parsed;
    const d = data as Partial<GoogleDataBlockedData>;
    return d?.type === "google_data_blocked" && typeof d.text === "string" ? (d as GoogleDataBlockedData) : null;
  } catch {
    return null;
  }
}

const NAME = { claude: "Claude", chatgpt: "ChatGPT" } as const;

const GATEWAY = `http://${import.meta.env.VITE_GATEWAY_HOST || "localhost"}:${import.meta.env.VITE_GATEWAY_PORT || "18789"}`;

function openUrl(url: string) {
  const invoke = window.electronAPI?.system?.invoke;
  if (invoke) void invoke("shell.openExternal", url);
  else window.open(url, "_blank", "noopener");
}

export function GoogleDataBlockedCard({ data, chatId }: { data: GoogleDataBlockedData; chatId?: string }) {
  const [checking, setChecking] = useState(false);
  const name = data.account ? NAME[data.account] : null;

  const signIn = () =>
    window.dispatchEvent(new CustomEvent("papr:open-settings", { detail: { tab: "models" } }));

  /** Forget the cached answer, then retry: a fresh check runs before Gmail/Drive is touched. */
  const recheck = async () => {
    setChecking(true);
    await fetch(`${GATEWAY}/api/google-data/recheck`, { method: "POST" }).catch(() => {});
    window.dispatchEvent(new CustomEvent("papr-onboarding-send", { detail: { chatId, message: "Recheck and try again." } }));
  };

  return (
    <div className="gdata-card" role="status">
      <p className="gdata-card__text">{data.text}</p>
      <div className="gdata-card__actions">
        {data.needsSignIn && name ? (
          <button type="button" className="gdata-card__btn gdata-card__btn--primary" onClick={signIn}>
            Sign in to {name}
          </button>
        ) : data.fixUrl ? (
          <button type="button" className="gdata-card__btn gdata-card__btn--primary" onClick={() => openUrl(data.fixUrl!)}>
            Open {name ?? ""} settings
          </button>
        ) : null}
        {data.reason !== "route" && (
          <button type="button" className="gdata-card__btn" onClick={() => void recheck()} disabled={checking}>
            {checking ? "Checking…" : "Recheck"}
          </button>
        )}
      </div>
    </div>
  );
}
