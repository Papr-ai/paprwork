/**
 * SignInRequiredBanner — shown when the Papr API key was revoked or the
 * session ended and only a fresh sign-in can fix it (PAPR_SIGN_IN_REQUIRED).
 * Stays until the person signs in; the OS notification is only a backup.
 */
import { useEffect, useState } from "react";
import "./UpdateBanner.css";

export function SignInRequiredBanner() {
  const [required, setRequired] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const papr = window.electronAPI?.papr;
    if (!papr?.getSignInRequired) return;
    void papr.getSignInRequired().then((v) => setRequired(!!v)).catch(() => {});
    const off = papr.onSignInRequired?.(() => setRequired(true));
    const onSuccess = () => {
      setRequired(false);
      setBusy(false);
      void papr.clearSignInRequired?.();
    };
    papr.onLoginSuccess(onSuccess);
    return () => {
      off?.();
      papr.removeLoginSuccessListener?.(onSuccess);
    };
  }, []);

  if (!required) return null;

  const signIn = () => {
    setBusy(true);
    void window.electronAPI?.papr
      ?.startLogin("login", "settings")
      .catch(() => setBusy(false));
  };

  return (
    <div className="update-banner update-banner--signin" data-state="error" role="alert">
      <div className="update-banner__content">
        <span className="update-banner__icon">!</span>
        <span className="update-banner__text">
          Sign in to Papr again. Publishing and cloud jobs are paused until you do.
        </span>
        <button className="update-banner__action" onClick={signIn} disabled={busy}>
          {busy ? "Opening…" : "Sign in"}
        </button>
      </div>
    </div>
  );
}
