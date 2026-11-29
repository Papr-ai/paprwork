/** Reads an app's declared notification kinds from its metadata.json (the file is the source of truth). */
import fs from "node:fs/promises";
import path from "node:path";
import { getAppService } from "../AppService.js";
import { cloudApiFetch } from "../../utils/cloudApiClient.js";
import { parseAppKinds, type AppNoticeKind } from "../../../core/notifications/appKinds.js";
import type { NoticeInput } from "../../../core/types/notices.js";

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

/** What the app passed to papr.notify, after the kind check. */
export interface NotifyArgs { needsAction?: unknown; due?: unknown; actions?: unknown; title: string }

/** The group an action item resolves by: the same on every device and for every teammate. */
export const appItemGroup = (appKey: string, key: string) => `app:${appKey}:item:${key}`;

/**
 * One notice for papr.notify, to you or to teammates. FYI: an event (seeing it clears it).
 * Action item (needsAction): a priority condition that stays in Needs you until the app resolves it
 * or you mark it done. The app's buttons come back to it as papr.onNotificationAction.
 */
export function appNotice(appKey: string, name: string, check: { kind: AppNoticeKind; level: "fyi" | "priority" },
  key: string, p: NotifyArgs, body?: string): NoticeInput {
  const act = p.needsAction === true;
  const buttons = (Array.isArray(p.actions) ? p.actions : []).flatMap((a) => {
    const x = a as { label?: unknown; id?: unknown };
    return typeof x?.label === "string" && x.label.trim() && typeof x.id === "string" && /^[\w.-]{1,40}$/.test(x.id)
      ? [{ label: x.label.trim().slice(0, 40), intent: `app:${x.id}` }] : [];
  }).slice(0, 3);
  const due = typeof p.due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.due) ? p.due : undefined;
  return {
    key: `app:${appKey}:${check.kind.id}:${key}`, kind: check.kind.id, type: act ? "condition" : "event",
    level: act ? "priority" : check.level, title: p.title.slice(0, 200), ...(body ? { body } : {}),
    source: { type: "app", id: appKey, name }, owner: { kind: "app", id: appKey, name },
    ...(act ? { resolveGroup: appItemGroup(appKey, key), ...(due ? { due } : {}) } : {}),
    actions: [...(act ? buttons : []), { label: "Open", intent: "open" }],
  };
}

/** papr.notify.resolve(key): clear the action item here, then for every teammate it was sent to. */
export async function resolveAppItem(appId: string, key: string): Promise<{ resolved: boolean; teammates: number }> {
  const { canonicalAppId } = await import("../collab/mentions.js");
  const { getNoticeService } = await import("./NoticeService.js");
  const appKey = await canonicalAppId(appId);
  const local = getNoticeService().resolveGroup(appItemGroup(appKey, key));
  let teammates = 0;
  try {
    const res = await cloudApiFetch("/v1/cloud/notices/send/resolve", { method: "POST", body: { group: appItemGroup(appKey, key) }, timeoutMs: 15_000 });
    if (res.ok) teammates = ((await res.json()) as { resolved?: number }).resolved ?? 0;
  } catch { /* offline or older server: your own copy is still cleared */ }
  return { resolved: local || teammates > 0, teammates };
}

/** Settings → Notifications: every app row carries its declared kinds (one chip each), and an installed
 *  app that declares kinds is listed before it has sent anything (Android channels). */
export async function withAppKinds<C extends { apps: { id: string; name: string }[] }>(center: C): Promise<C & { apps: { id: string; name: string; kinds: AppNoticeKind[] }[] }> {
  const { localAppFor } = await import("../collab/mentions.js");
  const kindsOf = async (appId: string) => {
    const local = await localAppFor(appId).catch(() => null);
    return local ? readAppKinds(local).catch(() => []) : [];
  };
  const listed = await Promise.all(center.apps.map(async (a) => ({ ...a, kinds: await kindsOf(a.id.replace(/^app:/, "")) })));
  const seen = new Set(listed.map((a) => a.id));
  const installed = await getAppService().listApps().catch(() => []);
  const declared = (await Promise.all(installed.filter((a) => !seen.has(`app:${a.id}`)).map(async (a) => ({ id: `app:${a.id}`, name: a.title, kinds: await readAppKinds(a.id).catch(() => []) }))))
    .filter((a) => a.kinds.length);
  return { ...center, apps: [...listed, ...declared] };
}
