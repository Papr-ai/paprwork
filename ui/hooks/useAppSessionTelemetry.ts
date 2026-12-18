import { useEffect } from "react";
import { trackEvent } from "../lib/telemetry";

/**
 * One app session = the pane is actually on screen. Fires paprwork_app_opened when the
 * pane becomes visible and paprwork_app_closed when it leaves (tab switch, unmount).
 * Warm LRU mounts, title changes and reloads do not fire; window backgrounding is not a close.
 */
export function useAppSessionTelemetry(appId: string, paneActive: boolean, isPublishedPreview: boolean): void {
  useEffect(() => {
    if (!paneActive) return;
    const surface = isPublishedPreview ? "cloud" : "local";
    trackEvent("paprwork_app_opened", { app_id: appId, surface } as Record<string, unknown>);
    // Activation: result inspected (first time opening a created app)
    if (!localStorage.getItem("papr-activation-result-inspected")) {
      localStorage.setItem("papr-activation-result-inspected", "true");
      trackEvent("paprwork_activation_result_inspected", { app_id: appId } as Record<string, unknown>);
    }
    // Activation: repeat value (second+ distinct app opened)
    const inspectedApps = JSON.parse(localStorage.getItem("papr-activation-inspected-apps") || "[]");
    if (!inspectedApps.includes(appId)) {
      inspectedApps.push(appId);
      localStorage.setItem("papr-activation-inspected-apps", JSON.stringify(inspectedApps));
      if (inspectedApps.length >= 2 && !localStorage.getItem("papr-activation-repeat-value")) {
        localStorage.setItem("papr-activation-repeat-value", "true");
        trackEvent("paprwork_activation_repeat_value", { apps_count: inspectedApps.length } as Record<string, unknown>);
      }
    }
    const openedAt = Date.now();
    return () => {
      trackEvent("paprwork_app_closed", {
        app_id: appId,
        time_open_ms: Date.now() - openedAt,
        surface,
      } as Record<string, unknown>);
    };
  }, [appId, isPublishedPreview, paneActive]);
}
