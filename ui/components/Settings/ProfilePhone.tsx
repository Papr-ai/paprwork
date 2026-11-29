/**
 * Phone on the Papr account, in Settings › Profile.
 *   ProfilePhoneLine  — the line under the email on the profile card (or "Add phone number").
 *   ProfilePhoneField — the Phone field in Edit profile: number → Send code → 6-digit code → Verify.
 * Verifying saves right away (server side); it doesn't wait for the form's Save.
 */
import { useCallback, useEffect, useState } from "react";
import { gateway } from "../../src/lib/gateway";

export interface AccountPhone {
  phone: string | null;
  verified: boolean;
  penLine?: string | null;
}

const EMPTY: AccountPhone = { phone: null, verified: false };

export function useAccountPhone(isLoggedIn: boolean) {
  const [state, setState] = useState<AccountPhone>(EMPTY);
  const refresh = useCallback(async () => {
    if (!isLoggedIn) return setState(EMPTY);
    const r = await gateway.send("account:phone-get", {}).catch(() => null);
    if (r?.success && r.data) setState(r.data as AccountPhone);
  }, [isLoggedIn]);
  useEffect(() => void refresh(), [refresh]);
  return { ...state, set: setState, refresh };
}

/** "+14155550142" → "+1 (415) 555-0142"; other countries keep E.164. */
export function formatPhone(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : e164;
}

export function ProfilePhoneLine({ phone, onAdd }: { phone: AccountPhone; onAdd: () => void }) {
  if (phone.phone && phone.verified) {
    return <div className="profile-merged__display-email profile-phone__line">{formatPhone(phone.phone)}</div>;
  }
  return (
    <button type="button" className="profile-merged__sync-link profile-phone__add" onClick={onAdd}>
      Add phone number
    </button>
  );
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const errorCode = (e: unknown) => ((e as { data?: { code?: string } })?.data?.code) ?? null;

export function ProfilePhoneField({ phone, onChange }: { phone: AccountPhone; onChange: (p: AccountPhone) => void }) {
  const [number, setNumber] = useState(phone.phone ?? "");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The number is on another account (usually a text-only one from texting Pen): offer to move it. */
  const [takenElsewhere, setTakenElsewhere] = useState(false);
  const [move, setMove] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const saved = Boolean(phone.verified && phone.phone);
  const unchanged = saved && number.replace(/[^\d+]/g, "") === phone.phone;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e));
      setTakenElsewhere(errorCode(e) === "phone_in_use");
    } finally {
      setBusy(false);
    }
  };

  const send = (moveIt = false) => run(async () => {
    setTakenElsewhere(false);
    const r = await gateway.send("account:phone-start", { phone: number, move: moveIt });
    setMove(moveIt);
    setSentTo((r.data as { phone: string }).phone);
    setCode("");
  });
  const verify = () => run(async () => {
    const r = await gateway.send("account:phone-verify", { phone: sentTo, code, move });
    const p = r.data as AccountPhone & { moved?: boolean };
    onChange(p);
    setNumber(p.phone ?? "");
    setSentTo(null);
    setMove(false);
    if (p.moved) setNote("Moved here. Texts to Pen from this number now land in this account. The old account is kept.");
  });
  const remove = () => run(async () => {
    await gateway.send("account:phone-remove", {});
    onChange(EMPTY);
    setNumber("");
  });

  return (
    <div className="form-group form-group--compact">
      <label className="form-label" htmlFor="profile-phone">
        Phone <span className="form-label__optional">(optional)</span>
      </label>
      <div className="profile-phone__row">
        <input id="profile-phone" type="tel" autoComplete="tel" className="form-input form-input--compact"
          placeholder="+1 415 555 0142" value={number} disabled={busy || Boolean(sentTo)}
          onChange={(e) => { setNumber(e.target.value); setError(null); setTakenElsewhere(false); }} />
        {saved && unchanged && !sentTo ? (
          <>
            <span className="profile-phone__ok">Verified</span>
            <button type="button" className="settings-btn settings-btn--ghost settings-btn--small" onClick={() => void remove()} disabled={busy}>Remove</button>
          </>
        ) : !sentTo ? (
          <button type="button" className="settings-btn settings-btn--secondary settings-btn--small"
            onClick={() => void send()} disabled={busy || number.replace(/\D/g, "").length < 7}>
            {busy ? "Sending…" : "Send code"}
          </button>
        ) : null}
      </div>
      {sentTo && (
        <div className="profile-phone__verify">
          <div className="profile-phone__hint">Enter the 6-digit code sent to {formatPhone(sentTo)}{move ? " to move it here" : ""}</div>
          <div className="profile-phone__row">
            <input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} aria-label="Code"
              className="form-input form-input--compact profile-phone__code" value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
            <button type="button" className="settings-btn settings-btn--primary settings-btn--small"
              onClick={() => void verify()} disabled={busy || code.length !== 6}>
              {busy ? "Verifying…" : "Verify"}
            </button>
            <button type="button" className="settings-btn settings-btn--ghost settings-btn--small"
              onClick={() => { setSentTo(null); setError(null); }} disabled={busy}>Change number</button>
          </div>
        </div>
      )}
      {!error && !sentTo && !saved && (
        <div className="profile-phone__hint">Used to sign in and so Pen knows texts are from you.</div>
      )}
      {error && <div className="profile-phone__error" role="alert">{error}</div>}
      {takenElsewhere && !sentTo && (
        <div className="profile-phone__move">
          <span>It's your number? Move it to this account. We'll text a code to prove it.</span>
          <button type="button" className="settings-btn settings-btn--secondary settings-btn--small"
            onClick={() => void send(true)} disabled={busy}>Move it here</button>
        </div>
      )}
      {note && <div className="profile-phone__hint profile-phone__note">{note}</div>}
    </div>
  );
}
