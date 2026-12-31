/**
 * apps.papr.ai Settings › AI Models: your own OpenAI, Claude and Google API keys, saved to your
 * private copy in the cloud vault (provider keys are never shared, memory vault_service).
 *
 * ChatGPT / Claude subscription sign-in happens in Papr Work on your computer. When the vault
 * says a provider key is that sign-in (source "oauth"), the web shows it and never offers to
 * replace it: a pasted key would overwrite the sign-in your cloud runs use.
 */
import { useCallback, useEffect, useState } from "react";
import { gateway } from "./webGateway";
import { openInDesktop } from "../desktop";

type Key = { name: string; source?: string };
type Provider = { id: string; name: string; keys: string[]; save: string; hint: string; signIn?: string };

/** keys: names the cloud reads, first wins. save: the name a pasted key is stored under. */
export const PROVIDERS: Provider[] = [
  { id: "openai", name: "OpenAI", keys: ["OPENAI_API_KEY"], save: "OPENAI_API_KEY", hint: "platform.openai.com/api-keys", signIn: "ChatGPT" },
  { id: "anthropic", name: "Claude", keys: ["ANTHROPIC_API_KEY"], save: "ANTHROPIC_API_KEY", hint: "console.anthropic.com", signIn: "Claude" },
  { id: "google", name: "Google", keys: ["GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_API_KEY"], save: "GOOGLE_GENERATIVE_AI_API_KEY", hint: "aistudio.google.com/apikey" },
];

export type ProviderState = "none" | "key" | "signed-in";
export function providerState(p: Provider, keys: Key[]): { state: ProviderState; name?: string } {
  const k = p.keys.map((n) => keys.find((x) => x.name === n)).find(Boolean);
  if (!k) return { state: "none" };
  return { state: k.source === "oauth" ? "signed-in" : "key", name: k.name };
}

const errText = (e: unknown) => (e instanceof Error && e.message ? e.message : "Couldn't save. Try again.");

function Card({ p, keys, reload }: { p: Provider; keys: Key[]; reload: () => Promise<void> }) {
  const { state, name } = providerState(p, keys);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await gateway.send("vault:add", { name: p.save, value: value.trim(), permission: "always", vaultAudience: "user" });
      setValue(""); setOpen(false); await reload();
    } catch (e) { setMsg(errText(e)); } finally { setBusy(false); }
  };
  const remove = async () => {
    if (!name || !window.confirm(`Remove your ${p.name} key?`)) return;
    setBusy(true); setMsg(null);
    try { await gateway.send("vault:delete", { name }); await reload(); }
    catch (e) { setMsg(errText(e)); } finally { setBusy(false); }
  };

  return (
    <div className="ai-provider-card">
      <div className="ai-provider-card__header">
        <h3 className="ai-provider-card__name">{p.name}</h3>
        <span className={`ai-provider-badge ai-provider-badge--${state === "none" ? "none" : "connected"}`}>
          {state === "none" ? "Not set up" : state === "key" ? "✓ API key" : `✓ ${p.signIn} sign-in`}
        </span>
      </div>
      <div className="ai-provider-card__apikey">
        {state === "signed-in" ? (
          <p className="settings-section__description">
            Signed in with {p.signIn} in Papr Work. To use an API key instead, sign out there first.
          </p>
        ) : state === "key" && !open ? (
          <div className="ai-provider-key-status">
            <span className="ai-provider-key-masked">••••••••</span>
            <div className="ai-provider-key-actions">
              <button type="button" className="settings-btn settings-btn--small" disabled={busy} onClick={() => setOpen(true)}>Replace</button>
              <button type="button" className="settings-btn settings-btn--small settings-btn--danger" disabled={busy} onClick={() => void remove()}>Remove</button>
            </div>
          </div>
        ) : !open ? (
          <button type="button" className="settings-btn settings-btn--secondary" style={{ width: "100%" }} onClick={() => setOpen(true)}>Add API key</button>
        ) : (
          <div className="ai-provider-key-input">
            <input type="password" className="form-input" autoComplete="off" placeholder={`Paste your ${p.name} API key`}
              aria-label={`${p.name} API key`} value={value} onChange={(e) => setValue(e.target.value)} />
            <div className="ai-provider-key-input-actions">
              <button type="button" className="settings-btn settings-btn--small" disabled={busy} onClick={() => { setOpen(false); setValue(""); }}>Cancel</button>
              <button type="button" className="settings-btn settings-btn--primary settings-btn--small" disabled={busy || !value.trim()} onClick={() => void save()}>
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
            <p className="ai-provider-key-hint">{p.hint}</p>
          </div>
        )}
        {msg && <p className="settings-section__description" role="alert">{msg}</p>}
      </div>
    </div>
  );
}

export function WebModels() {
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try { setKeys(((await gateway.send("vault:list")).data as Key[]) ?? []); setError(null); }
    catch (e) { setError(errText(e)); setKeys((k) => k ?? []); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);

  return (
    <div className="settings-content settings-content--full-width">
      <div className="settings-section">
        <h2 className="settings-section__title">AI Models</h2>
        <p className="settings-section__description">
          Your own AI provider keys, used for your cloud runs. Only you can use them. Saved keys can&apos;t be viewed here.
        </p>
        <p className="settings-section__description">
          Signing in with a ChatGPT or Claude subscription happens in Papr Work on your computer.{" "}
          <button type="button" className="settings-btn settings-btn--small" onClick={() => openInDesktop("Open Settings › AI Models.")}>Open Papr Work</button>
        </p>
        {error && <p className="settings-section__description" role="alert">{error}</p>}
      </div>
      {keys === null ? <p className="settings-section__description">Loading…</p> : (
        <div className="ai-providers-grid">
          {PROVIDERS.map((p) => <Card key={p.id} p={p} keys={keys} reload={reload} />)}
        </div>
      )}
    </div>
  );
}
