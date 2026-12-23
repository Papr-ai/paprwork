/**
 * apps.papr.ai Settings › Connectors & API Keys. Connectors sign in from the browser (WebConnectors);
 * API keys are the desktop screen backed by the cloud vault. Both live in your vault, so they work
 * on every device.
 */
import { useCallback, useState } from "react";
import { IntegrationKeysTab } from "../../components/Settings/IntegrationKeysTab";
import { WebConnectors } from "./WebConnectors";
import "../../components/Settings/ConnectionsUi.css";
import "../../components/Settings/ConnectionsView.css";

type Sub = "services" | "keys";
const SUB_KEY = "papr.web.connectionsSub";
const readSub = (): Sub => { try { return sessionStorage.getItem(SUB_KEY) === "keys" ? "keys" : "services"; } catch { return "services"; } };

export function WebKeys() {
  const [sub, setSub] = useState<Sub>(readSub);
  const [count, setCount] = useState(0);
  const onCount = useCallback((n: number) => setCount(n), []);
  const pick = (s: Sub) => { setSub(s); try { sessionStorage.setItem(SUB_KEY, s); } catch { /* private mode */ } };
  return (
    <div className="settings-content connections-view">
      <header className="connections-view__head">
        <h2 className="connections-view__h1">Connectors &amp; API Keys</h2>
        <p className="connections-view__sub">
          Let Pen work in the tools you already use. Sign in once and it works on every device. API keys for your own code live here too.
        </p>
      </header>
      <div className="connections-view__tabs" role="tablist" aria-label="Connection type">
        {([["services", "Connectors"], ["keys", "API keys"]] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={sub === id}
            className={`connections-view__tab${sub === id ? " is-active" : ""}`} onClick={() => pick(id)}>
            {label}
            {id === "services" && count > 0 && <span className="connections-view__count">{count}</span>}
          </button>
        ))}
      </div>
      {sub === "services" ? (
        <div role="tabpanel" aria-label="Connectors"><WebConnectors onCount={onCount} /></div>
      ) : (
        <div role="tabpanel" aria-label="API keys">
          <p className="connections-view__sub">To change a key, paste it again: saved keys can&apos;t be viewed here.</p>
          <IntegrationKeysTab embedded />
        </div>
      )}
    </div>
  );
}
