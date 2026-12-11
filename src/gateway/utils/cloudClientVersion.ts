/**
 * Desktop version on every cloud call, and "Update Papr to continue" when the server
 * says this version is too old (426, memory services/client_version_gate.py).
 */
import { getNoticeService } from "../services/notifications/NoticeService.js";

export const APP_VERSION_HEADER = "X-Papr-App-Version";

export function cloudClientVersionHeaders(): Record<string, string> {
  const v = process.env.PAPRWORK_APP_VERSION?.trim();
  return v ? { [APP_VERSION_HEADER]: v } : {};
}

let raisedFor: string | null = null;

/** Call with any cloud response. On 426, raise one urgent notice (once per minimum). */
export function noteCloudUpdateRequired(res: Response): void {
  if (res.status !== 426) return;
  const min = res.headers.get("X-Papr-Min-Version")?.trim() || "the latest version";
  if (raisedFor === min) return;
  raisedFor = min;
  try {
    getNoticeService().notify({
      key: "app.update_required", kind: "app.update_required", type: "condition", level: "urgent",
      title: "Update Papr to continue",
      body: `This version of Papr Work can no longer use Papr Cloud. Update to ${min} to keep syncing and running cloud jobs.`,
      source: { type: "platform", id: "updater", name: "Papr Work" },
      owner: { kind: "account", id: "settings", name: "About", section: "about" },
      actions: [{ label: "Update", intent: "update.install" }],
    });
  } catch {
    /* notices not ready yet: the server raises the same notice from the heartbeat */
  }
}
