/**
 * apps.papr.ai shell: the Papr Work left rail on every signed-in page (Focus, Apps, Settings).
 * Mounted into <aside id="rail-root" data-view="…"> (cloudAppDiscoverHtml.ts). Built by
 * scripts/build-settings-web.mjs with the same web stand-ins as Settings.
 */
import { createRoot } from "react-dom/client";
import "../../styles/liquid-glass.css";
import "../../components/Layout/AppLayout.css";
import "../../components/Sidebar/Sidebar.css";
import "./webShell.css";
import { installWebElectronApi } from "../settings/webElectronApi";
import { AgentPersonalizeSheet } from "../../components/Agent/AgentPersonalizeSheet";
import { WebRail, type WebView } from "./WebRail";

const VIEWS: WebView[] = ["focus", "mine", "discover", "settings", "chat"];
const w = window as unknown as { electronAPI?: unknown };
if (!w.electronAPI) installWebElectronApi();

const el = document.getElementById("rail-root");
if (el) {
  const v = el.dataset.view as WebView;
  createRoot(el).render(
    <>
      <WebRail view={VIEWS.includes(v) ? v : "focus"} />
      <AgentPersonalizeSheet />
    </>,
  );
}
