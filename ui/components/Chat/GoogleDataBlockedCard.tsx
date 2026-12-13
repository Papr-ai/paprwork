/**
 * Shown when a Gmail/Drive tool was refused because the chat's model may train
 * on the data (Google API Limited Use). One line, one fix link, one Recheck.
 */
import { useState } from "react";
import { ensureSettingsTab } from "../../lib/ensureSettingsTab";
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

/** Where the training switch lives, step by step (shown behind the ⓘ). */
const HOW_TO: Record<"claude" | "chatgpt", { url: string; steps: string[] }> = {
  claude: {
    url: "https://claude.ai/settings/data-privacy-controls",
    steps: [
      "Open claude.ai → Settings → Privacy.",
      'Turn off "Help improve Claude".',
      "Come back here and click Recheck.",
    ],
  },
  chatgpt: {
    url: "https://chatgpt.com/#settings/DataControls",
    steps: [
      "Open chatgpt.com → Settings → Data controls.",
      'Turn off "Improve the model for everyone" (and the Codex one, if shown).',
      "Come back here and click Recheck.",
    ],
  },
};

const GATEWAY = `http://${import.meta.env.VITE_GATEWAY_HOST || "localhost"}:${import.meta.env.VITE_GATEWAY_PORT || "18789"}`;

function openUrl(url: string) {
  const invoke = window.electronAPI?.system?.invoke;
  if (invoke) void invoke("shell.openExternal", url);
  else window.open(url, "_blank", "noopener");
}

export function GoogleDataBlockedCard({
  data,
  chatId,
  onRetry,
}: {
  data: GoogleDataBlockedData;
  chatId?: string;
  /** Called after Recheck clears the cache. Default: send "Recheck and try again." in the chat. */
  onRetry?: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [showHow, setShowHow] = useState(false);
  const how = data.account ? HOW_TO[data.account] : null;
  const name = data.account ? NAME[data.account] : null;

  /**
   * Claude: the training setting is only readable with a full Claude Code login
   * (Papr's setup-token can't read it), so open Terminal on `claude auth login`.
   * ChatGPT: reconnect in Settings. Either way the next step is Recheck, no restart.
   */
  const signIn = async () => {
    if (data.account === "claude") {
      const r = await window.electronAPI?.oauth?.claude?.openAuthLoginTerminal?.().catch(() => null);
      const cmd = r?.command ?? "claude auth login";
      if (r?.success) {
        setHint("Finish signing in in the Terminal window, then click Recheck.");
      } else {
        const copied = await navigator.clipboard?.writeText(cmd).then(() => true, () => false);
        setHint(`${copied ? "Copied" : "Run"} "${cmd}" — paste it into Terminal, sign in, then click Recheck.`);
      }
      return;
    }
    ensureSettingsTab({ section: "models" });
    setHint(`Reconnect ${name ?? "your account"} in Settings, then come back and click Recheck.`);
  };

  /** Forget the cached answer, then retry: a fresh check runs before Gmail/Drive is touched. */
  const recheck = async () => {
    setChecking(true);
    await fetch(`${GATEWAY}/api/google-data/recheck`, { method: "POST" }).catch(() => {});
    if (onRetry) onRetry();
    else window.dispatchEvent(new CustomEvent("papr-onboarding-send", { detail: { chatId, message: "Recheck and try again." } }));
    setChecking(false);
  };

  return (
    <div className="gdata-card" role="status">
      <div className="gdata-card__head">
        <p className="gdata-card__text">{data.text}</p>
        {how && (
          <button
            type="button"
            className="gdata-card__info"
            aria-label={`How to turn off training in ${name}`}
            aria-expanded={showHow}
            title={`How to turn off training in ${name}`}
            onClick={() => setShowHow((v) => !v)}
          >
            i
          </button>
        )}
      </div>
      {showHow && how && (
        <div className="gdata-card__how">
          <ol>
            {how.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <button type="button" className="gdata-card__link" onClick={() => openUrl(how.url)}>
            Open {name} privacy settings ↗
          </button>
        </div>
      )}
      <div className="gdata-card__actions">
        {data.needsSignIn && name ? (
          <button type="button" className="gdata-card__btn gdata-card__btn--primary" onClick={() => void signIn()}>
            {data.account === "claude" ? "Sign in to Claude Code" : `Sign in to ${name}`}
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
      {hint && <p className="gdata-card__hint">{hint}</p>}
    </div>
  );
}
