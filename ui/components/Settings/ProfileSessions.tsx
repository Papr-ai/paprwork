/**
 * Where you're logged in (Settings › Profile): every device signed in to this account, with
 * Log out per device and Log out everywhere else (includes AI app connections like Claude).
 * This device is listed first; its Log out is the normal sign-out of this app (onLogout).
 */
import { useCallback, useEffect, useState } from "react";
import { gateway } from "../../src/lib/gateway";

export interface Session {
  id: string;
  label: string;
  kind: "desktop" | "web" | "mcp" | "unknown";
  location: string | null;
  createdAt: string | null;
  lastActiveAt: string | null;
  current: boolean;
}

const day = (d: string) => new Date(d).toLocaleDateString(undefined, { month: "short", day: "numeric" });


// The server only knows when a session started, not when it was last used, so other devices
// show "Signed in <date>" only. This device is the one you're using: "Active now".
function detail(s: Session): string {
  const signed = s.createdAt ? `${s.kind === "mcp" ? "Connected" : "Signed in"} ${day(s.createdAt)}` : "";
  return [s.location, signed, s.current ? "Active now" : ""].filter(Boolean).join(" · ");
}

// This app knows what it is, even when its sign-in predates device names on the server.
const OS = typeof navigator === "undefined" ? "" : /Mac/i.test(navigator.platform || navigator.userAgent) ? "Mac"
  : /Win/i.test(navigator.platform || navigator.userAgent) ? "Windows" : "Linux";
/** apps.papr.ai sets this: the session in use is this browser, not the desktop app. */
export const sessionsEnv = { web: false };
export const thisAppLabel = () => (sessionsEnv.web ? "This browser" : `Papr for ${OS || "desktop"}`);
const labelOf = (s: Session) => (s.current ? thisAppLabel() : s.label);

async function ask<T>(type: string, payload: Record<string, unknown> = {}): Promise<T> {
  const r = await gateway.send(type, payload);
  if (!r?.success) throw new Error(r?.error || "Something went wrong. Try again.");
  return r.data as T;
}

export function ProfileSessions({ isLoggedIn, onLogout }: { isLoggedIn: boolean; onLogout?: () => void }) {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    const r = await gateway.send("account:sessions-list", {}).catch(() => null);
    if (r?.success) return setSessions((r.data as { sessions: Session[] }).sessions);
    if ((r?.data as { code?: string } | undefined)?.code === "unavailable") return setUnavailable(true); // server not updated yet
    setError("Couldn't load your devices.");
  }, []);
  useEffect(() => { if (isLoggedIn) void load(); }, [isLoggedIn, load]);
  if (!isLoggedIn) return null;
  // Server without this feature yet: keep a plain Log out so this device can still sign out.
  if (unavailable) return onLogout ? (
    <div className="profile-sessions profile-sessions__header">
      <span />
      <button type="button" className="profile-sessions__logout" onClick={onLogout}>Log out</button>
    </div>
  ) : null;
  if (!sessions && !error) return null;

  const run = async (key: string, confirmText: string, fn: () => Promise<unknown>) => {
    if (!window.confirm(confirmText)) return;
    setBusy(key);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const others = (sessions ?? []).filter((s) => !s.current);

  return (
    <div className="profile-sessions">
      <div className="profile-sessions__header">
        <h3 className="profile-sessions__title">Where you're logged in</h3>
        {!sessions && onLogout && (
          <button type="button" className="profile-sessions__logout" onClick={onLogout}>Log out</button>
        )}
        {others.length > 0 && (
          <button type="button" className="profile-sessions__all" disabled={busy !== null}
            onClick={() => void run("all", "Log out everywhere except this device? Claude and other connected AI apps will need to reconnect.",
              () => ask("account:sessions-others"))}>
            {busy === "all" ? "Logging out…" : "Log out everywhere else"}
          </button>
        )}
      </div>
      {error && (
        <div className="profile-sessions__error">
          {error} <button type="button" className="profile-merged__sync-link" onClick={() => void load()}>Try again</button>
        </div>
      )}
      <ul className="profile-sessions__list">
        {(sessions ?? []).map((s) => (
          <li key={s.id} className="profile-sessions__row">
            <div className="profile-sessions__text">
              <span className="profile-sessions__label">{labelOf(s)}{s.current && <em> · This device</em>}</span>
              <span className="profile-sessions__detail">{detail(s)}</span>
            </div>
            {s.current ? onLogout && (
              <button type="button" className="profile-sessions__logout" disabled={busy !== null} onClick={onLogout}>
                Log out
              </button>
            ) : (
              <button type="button" className="profile-sessions__logout" disabled={busy !== null}
                onClick={() => void run(s.id, `Log out ${labelOf(s)}? It will need to sign in again.`,
                  () => ask("account:sessions-end", { id: s.id }))}>
                {busy === s.id ? "Logging out…" : "Log out"}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
