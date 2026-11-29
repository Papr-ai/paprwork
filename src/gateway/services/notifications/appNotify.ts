/** Reads an app's declared notification kinds from its metadata.json (the file is the source of truth). */
import fs from "node:fs/promises";
import path from "node:path";
import { getAppService } from "../AppService.js";
import { cloudApiFetch } from "../../utils/cloudApiClient.js";
import { parseAppKinds, type AppNoticeKind } from "../../../core/notifications/appKinds.js";

export async function readAppKinds(appId: string): Promise<AppNoticeKind[]> {
  const dir = await getAppService().getAppPath(appId);
  if (!dir) throw new Error(`Unknown app ${appId}`);
  try {
    return parseAppKinds(JSON.parse(await fs.readFile(path.join(dir, "metadata.json"), "utf8")));
  } catch {
    return [];
  }
}

/** papr.notify({ to }): the server checks everyone is in your org, rate-limits, and puts it on their list.
 *  Each teammate's desktop pulls it (notices sync) and routes it by their own settings. */
export async function sendToTeammates(to: unknown[], notice: Record<string, unknown>): Promise<{ sent: string[] }> {
  const ids = [...new Set(to.filter((u): u is string => typeof u === "string" && !!u.trim()))].slice(0, 20);
  if (!ids.length) throw new Error("papr.notify `to` needs teammate user ids (see papr.people())");
  const res = await cloudApiFetch("/v1/cloud/notices/send", { method: "POST", body: { to: ids, notice }, timeoutMs: 15_000 });
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 200);
    try { detail = (JSON.parse(text) as { detail?: string }).detail ?? detail; } catch { /* not JSON */ }
    throw new Error(res.status === 404 ? "Sending to teammates isn't available on this server yet" : detail);
  }
  return JSON.parse(text) as { sent: string[] };
}

/** papr.notify({ to, action }): an action item. Sent as a mention (an ask), notified now, tied to the app. */
export async function askTeammates(
  to: unknown[], ask: { text: string; action: { title: string; due?: string | null }; context: { appId: string; appName: string } },
): Promise<string[]> {
  const ids = [...new Set(to.filter((u): u is string => typeof u === "string" && !!u.trim()))].slice(0, 20);
  if (!ids.length) throw new Error("papr.notify `to` needs teammate user ids (see papr.people())");
  const { sendMention } = await import("../collab/mentions.js");
  const items = await sendMention({ toUserIds: ids, text: ask.text, action: ask.action, context: ask.context, notify: true });
  return items.map((m) => m.toUserId);
}
