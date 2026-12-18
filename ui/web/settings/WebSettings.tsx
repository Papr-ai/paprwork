/**
 * Settings on apps.papr.ai: the Papr Work Settings sidebar and tabs, in the browser.
 * Each tab is the desktop component; tabs that aren't on the web yet say where to find them.
 */
import { useEffect, useState } from "react";
import type { SettingsTab } from "../../types/settings";
import { SETTINGS_NAV } from "../../components/Settings/settingsNav";
import { ProfileTab } from "../../components/Settings/ProfileTab";
import { BrandTab } from "../../components/Settings/BrandTab";
import { BillingTab } from "../../components/Settings/BillingTab";
import { PaprLoginSection } from "../../components/Settings/PaprLoginSection";
import { WebKeys } from "./WebKeys";
import { WebModels } from "./WebModels";
import { openInDesktop } from "../desktop";

/** Built for the web so far, in nav order. The rest arrive one PR at a time. */
export const WEB_TABS: SettingsTab[] = ["profile", "models", "connections", "team", "brand", "billing"];
const LIVE = new Set<SettingsTab>(["profile", "models", "connections", "team", "brand", "billing"]);

const fromHash = (): SettingsTab => {
  const t = window.location.hash.replace(/^#/, "") as SettingsTab;
  return WEB_TABS.includes(t) ? t : "profile";
};

function Soon({ label }: { label: string }) {
  return (
    <div className="settings-content"><div className="settings-section">
      <h2>{label}</h2>
      <p className="settings-section__description">
        {label} is coming to the web soon. For now, change it in Papr Work on your computer.
      </p>
      <button type="button" className="settings-btn" style={{ marginTop: 12 }}
        onClick={() => openInDesktop(`Open Settings › ${label}.`)}>Open Papr Work</button>
    </div></div>
  );
}

export function WebSettings() {
  const [tab, setTab] = useState<SettingsTab>(fromHash);
  useEffect(() => {
    const on = () => setTab(fromHash());
    window.addEventListener("hashchange", on);
    // Profile's "Connect" chips ask for another tab the desktop way.
    const open = (e: Event) => {
      const t = (e as CustomEvent<{ tab?: SettingsTab }>).detail?.tab;
      if (t && WEB_TABS.includes(t)) window.location.hash = t;
    };
    window.addEventListener("papr:open-settings", open);
    return () => { window.removeEventListener("hashchange", on); window.removeEventListener("papr:open-settings", open); };
  }, []);
  const nav = SETTINGS_NAV.filter((n) => WEB_TABS.includes(n.id));
  const label = nav.find((n) => n.id === tab)?.label ?? "Settings";

  return (
    <div className="settings-view settings-view--web">
      <aside className="settings-view__sidebar">
        <div className="settings-view__sidebar-header"><h1 className="settings-view__title">Settings</h1></div>
        <nav className="settings-view__nav" aria-label="Settings sections">
          {nav.map((item) => (
            <a key={item.id} href={`#${item.id}`} className={`settings-tab ${tab === item.id ? "settings-tab--active" : ""}`}
              aria-current={tab === item.id ? "page" : undefined}>
              {item.icon}<span className="settings-tab__label">{item.label}</span>
            </a>
          ))}
        </nav>
      </aside>
      <div className="settings-view__main"><div className="settings-view__content">
        {tab === "profile" && <ProfileTab />}
        {tab === "team" && (
          <div className="settings-content"><PaprLoginSection view="team" /></div>
        )}
        {tab === "models" && <WebModels />}
        {tab === "connections" && <WebKeys />}
        {tab === "brand" && <BrandTab />}
        {tab === "billing" && <BillingTab />}
        {!LIVE.has(tab) && <Soon label={label} />}
      </div></div>
    </div>
  );
}
