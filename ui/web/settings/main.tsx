/**
 * apps.papr.ai/settings: the Papr Work Settings screens in the browser. Data comes from
 * /settings-api (the app host, with your session); the desktop gateway and electronAPI are
 * swapped for web versions (scripts/build-settings-web.mjs + installWebElectronApi).
 */
import { createRoot } from "react-dom/client";
import "../../styles/liquid-glass.css";
import "../../components/Settings/SettingsView.css";
import "./webSettings.css";
import { installWebElectronApi } from "./webElectronApi";
import { sessionsEnv } from "../../components/Settings/ProfileSessions";
import { WebSettings } from "./WebSettings";

installWebElectronApi();
sessionsEnv.web = true;

const el = document.getElementById("settings-root");
if (el) createRoot(el).render(<WebSettings />);
