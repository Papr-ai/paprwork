/**
 * apps.papr.ai Settings › Connectors & API Keys. API keys are the desktop screen, backed by the
 * cloud vault. Connectors (sign-ins, website logins) live on the computer that uses them, so they
 * stay in Papr Work for now.
 */
import { IntegrationKeysTab } from "../../components/Settings/IntegrationKeysTab";
import { openInDesktop } from "../desktop";
import "../../components/Settings/ConnectionsUi.css";
import "../../components/Settings/ConnectionsView.css";

export function WebKeys() {
  return (
    <div className="settings-content connections-view">
      <header className="connections-view__head">
        <h2 className="connections-view__h1">Connectors &amp; API Keys</h2>
        <p className="connections-view__sub">
          API keys for your apps and jobs. Saved to your team&apos;s vault, so they work on every device.
          To change a key, paste it again: saved keys can&apos;t be viewed here.
        </p>
        <p className="connections-view__sub">
          Connectors (signing in to Linear, Notion and other tools) are set up in Papr Work on your computer.{" "}
          <button type="button" className="svc-btn" onClick={() => openInDesktop("Open Settings › Connectors.")}>Open Papr Work</button>
        </p>
      </header>
      <div role="tabpanel" aria-label="API keys"><IntegrationKeysTab embedded /></div>
    </div>
  );
}
