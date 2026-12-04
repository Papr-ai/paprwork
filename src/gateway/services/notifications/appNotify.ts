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

export { appItemGroup, appNotice, type NotifyArgs } from "../../../core/notifications/appNotice.js";
import { appItemGroup, appNotice, type NotifyArgs } from "../../../core/notifications/appNotice.js";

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

/** A press on a published-only app's action item: the server keeps it until the app opens (claim). */
export async function recordRemotePress(key: string, action: string): Promise<{ recorded: boolean; error?: string }> {
  try {
    const res = await cloudApiFetch("/v1/cloud/notices/actions", { method: "POST", body: { key: key.slice(0, 300), action: action.slice(0, 40) }, timeoutMs: 15_000 });
    if (res.ok) return { recorded: true };
    return { recorded: false, error: res.status === 404 ? "This app can't take presses from Papr Work yet" : `HTTP ${res.status}` };
  } catch (e) {
    return { recorded: false, error: e instanceof Error ? e.message : String(e) };
  }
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

/**
 * papr.notify for one app, from any caller (the app's page over the websocket, or its jobs and
 * backend actions over HTTP). The kind must be declared; `to` sends to teammates through the server.
 */
export async function sendAppNotice(appId: string, name: string, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (typeof p.title !== "string" || !p.title.trim()) throw new Error("papr.notify needs a title");
  const { checkAppNotify } = await import("../../../core/notifications/appKinds.js");
  const check = checkAppNotify(await readAppKinds(appId), { kind: p.kind, level: p.level });
  if (!check.ok) throw new Error(check.error);
  const body = typeof p.body === "string" ? p.body.slice(0, 500) : undefined;
  const key = typeof p.key === "string" && p.key ? p.key.slice(0, 200) : p.title;
  const args = p as unknown as NotifyArgs;
  const { trackFeature } = await import("../featureTelemetry.js");
  if (Array.isArray(p.to) && p.to.length) {
    const { canonicalAppId } = await import("../collab/mentions.js");
    // The publisher's id, so every teammate's install files it under the same app.
    const notice = appNotice(await canonicalAppId(appId), name, check, key, args, body);
    const out = await sendToTeammates(p.to, notice as unknown as Record<string, unknown>);
    trackFeature("paprwork_app_notify_sent", { audience: "teammates", api: "notify", level: notice.level, needs_action: notice.type === "condition", recipients: out.sent.length });
    return { sent: out.sent.length > 0, to: out.sent, kind: check.kind.id, level: notice.level, needsAction: notice.type === "condition" };
  }
  // Sent to you unless the app says it's not about you (then it stays inside the app).
  const { getNoticeService } = await import("./NoticeService.js");
  const n = getNoticeService().notify({ ...appNotice(appId, name, check, key, args, body), forYou: p.forYou !== false });
  trackFeature("paprwork_app_notify_sent", { audience: p.forYou === false ? "in_app" : "you", api: "notify", level: check.level, delivered: !!n });
  return { sent: !!n, kind: check.kind.id, level: check.level };
}
