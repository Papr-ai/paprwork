/**
 * Email on a text-only Papr account (made by texting Pen), in Settings › Profile. #1159 flows 5–6.
 *   ProfileEmailNote  — under the profile card: what's at risk without an email, one action.
 *   ProfileEmailField — Email in Edit profile: email → Send code → 6-digit code → Verify.
 * If the email already has its own account, the user picks their main account. Picking it moves
 * this account's phone there (and signs them in to it); nothing is deleted.
 */
import { useCallback, useEffect, useState } from "react";
import { gateway } from "../../src/lib/gateway";

export interface AccountEmail { email: string | null; textOnly?: boolean }
interface Summary { email?: string | null; phone?: string | null; since?: string | null }

export function useAccountEmail(isLoggedIn: boolean) {
  const [state, setState] = useState<AccountEmail>({ email: null, textOnly: false });
  const refresh = useCallback(async () => {
    if (!isLoggedIn) return setState({ email: null, textOnly: false });
    const r = await gateway.send("account:email-get", {}).catch(() => null);
    if (r?.success && r.data) setState(r.data as AccountEmail);
  }, [isLoggedIn]);
  useEffect(() => void refresh(), [refresh]);
  return { ...state, set: setState, refresh };
}

export function ProfileEmailNote({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="profile-email__note">
      <span>No email on this account yet. Add one so you can sign in on another computer and recover it.</span>
      <button type="button" className="profile-merged__sync-link" onClick={onAdd}>Add email</button>
    </div>
  );
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Fail = { data?: { code?: string; other?: Summary; me?: Summary } };
const since = (d?: string | null) => (d ? `Since ${new Date(d).toLocaleDateString(undefined, { month: "short", year: "numeric" })}` : "");

export function ProfileEmailField({ onChange, onSwitched }: {
  onChange: (e: AccountEmail) => void;
  /** The phone moved to the email's account: sign in to that account. */
  onSwitched: (email: string) => void;
}) {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<{ other: Summary; me: Summary } | null>(null);
  const [switchTo, setSwitchTo] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      const d = (e as Fail).data;
      if (d?.code === "email_in_use" && d.other) setPick({ other: d.other, me: d.me ?? {} });
      else setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const send = (sw = false) => run(async () => {
    setPick(null);
    const r = await gateway.send("account:email-start", { email, switch: sw });
    setSwitchTo(sw);
    setSentTo((r.data as { email: string }).email);
    setCode("");
  });
  const verify = () => run(async () => {
    const r = await gateway.send("account:email-verify", { email: sentTo, code, switch: switchTo });
    const d = r.data as AccountEmail & { switched?: boolean };
    setSentTo(null);
    if (d.switched && d.email) return onSwitched(d.email);
    onChange({ email: d.email, textOnly: false });
  });
  const keepThis = () => { setPick(null); setEmail(""); };

  return (
    <div className="form-group form-group--compact">
      <label className="form-label" htmlFor="profile-email-add">Email</label>
      <div className="profile-phone__row">
        <input id="profile-email-add" type="email" autoComplete="email" className="form-input form-input--compact"
          placeholder="your@email.com" value={email} disabled={busy || Boolean(sentTo)}
          onChange={(e) => { setEmail(e.target.value); setError(null); setPick(null); }} />
        {!sentTo && !pick && (
          <button type="button" className="settings-btn settings-btn--secondary settings-btn--small"
            onClick={() => void send()} disabled={busy || !/.+@.+\..+/.test(email)}>
            {busy ? "Sending…" : "Send code"}
          </button>
        )}
      </div>
      {pick && (
        <div className="profile-email__pick" role="group" aria-label="Pick your main account">
          <div className="profile-phone__hint">{pick.other.email} already has a Papr account. Which one is your main account?</div>
          <button type="button" className="profile-email__choice" onClick={() => void send(true)} disabled={busy}>
            <strong>{pick.other.email}</strong><span>{since(pick.other.since)}</span>
            <em>Use this one. Your phone moves there, so Pen texts land there.</em>
          </button>
          <button type="button" className="profile-email__choice" onClick={keepThis} disabled={busy}>
            <strong>This phone account</strong><span>{[pick.me.phone, since(pick.me.since)].filter(Boolean).join(" · ")}</span>
            <em>Keep using this one. Add a different email.</em>
          </button>
        </div>
      )}
      {sentTo && (
        <div className="profile-phone__verify">
          <div className="profile-phone__hint">Enter the 6-digit code sent to {sentTo}{switchTo ? " to switch to that account" : ""}</div>
          <div className="profile-phone__row">
            <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} aria-label="Email code"
              className="form-input form-input--compact profile-phone__code" value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
            <button type="button" className="settings-btn settings-btn--primary settings-btn--small"
              onClick={() => void verify()} disabled={busy || code.length !== 6}>
              {busy ? "Verifying…" : switchTo ? "Verify and switch" : "Verify"}
            </button>
            <button type="button" className="settings-btn settings-btn--ghost settings-btn--small"
              onClick={() => { setSentTo(null); setError(null); }} disabled={busy}>Change email</button>
          </div>
        </div>
      )}
      {!error && !sentTo && !pick && (
        <div className="profile-phone__hint">Only a verified email is saved. You can then sign in with it or your phone.</div>
      )}
      {error && <div className="profile-phone__error" role="alert">{error}</div>}
    </div>
  );
}
