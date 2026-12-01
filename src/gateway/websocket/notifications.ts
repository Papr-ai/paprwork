/**
 * notifications:* — the UI reads and clears notices.
 *   notifications:list     → open notices
 *   notifications:snapshot → open notices + your settings (Focus › Needs you, the count on Pen)
 *   notifications:later / unlater   → put one off until 3 PM / 9 AM tomorrow, or bring it back
 *   notifications:mute / unmute     → mute a source for an hour, or undo it
 *   notifications:viewing  → what's on screen (marks it seen, suppresses FYI on it)
 *   notifications:seen     → you looked at a thing
 *   notifications:resolve  → clear one notice by key (e.g. "Not now" on a request)
 *   notifications:app      → a mini-app's notification.show (source = that app, capped at Priority)
 *   notifications:app-notify → papr.notify({ kind, to? }): kind must be declared in the app's metadata.json;
 *                              with `to`, teammates get it through memory /v1/cloud/notices/send
 *   notifications:app-people → papr.people(): teammates an app can notify (org members, you included)
 *   notifications:app-resolve → papr.notify.resolve(key): the app cleared an action item, for everyone
 *   notifications:update   → update downloaded (ready) or gone (anything else); a platform condition
 *   notifications:clicked  → you clicked its OS notification (events done, conditions seen)
 *   notifications:center / set-prefs / reset-prefs → Settings → Notifications
 *   notifications:stats    → how much reached you in the last N days (counts only)
 */
import type { WebSocket } from "ws";
import type { NotifyArgs } from "../services/notifications/appNotify.js";
import type { WSMessage } from "./index.js";
import { sendError, sendResponse } from "./index.js";
import { getNoticeService } from "../services/notifications/NoticeService.js";
import type { NoticeOwnerKind } from "../../core/types/notices.js";

const OWNER_KINDS = new Set<NoticeOwnerKind>(["chat", "app", "account"]);

function ownerKind(v: unknown): NoticeOwnerKind | undefined {
  return typeof v === "string" && OWNER_KINDS.has(v as NoticeOwnerKind) ? (v as NoticeOwnerKind) : undefined;
}

/** Settings rows for apps carry each app's declared kinds (read from metadata.json). */
async function withKinds<C extends { apps: { id: string; name: string }[] }>(c: C) {
  const { withAppKinds } = await import("../services/notifications/appNotify.js");
  return withAppKinds(c).catch(() => c);
}

export async function setupNotificationHandlers(ws: WebSocket, message: WSMessage): Promise<void> {
  try {
    const service = getNoticeService();
    const p = (message.payload ?? {}) as Record<string, unknown>;
    switch (message.type) {
      case "notifications:list":
        sendResponse(ws, { id: message.id, success: true, data: service.listOpen() });
        return;
      case "notifications:snapshot":
        sendResponse(ws, { id: message.id, success: true, data: service.snapshot() });
        return;
      case "notifications:later":
      case "notifications:unlater": {
        if (typeof p.key !== "string" || !p.key) throw new Error("key required");
        const data = message.type === "notifications:later" ? { until: service.later(p.key) } : { ok: service.unlater(p.key) };
        sendResponse(ws, { id: message.id, success: true, data });
        return;
      }
      case "notifications:mute":
      case "notifications:unmute": {
        if (typeof p.sourceId !== "string" || !p.sourceId) throw new Error("sourceId required");
        { const { trackFeature } = await import("../services/featureTelemetry.js"); trackFeature("paprwork_notification_action", { action: message.type === "notifications:mute" ? "muted" : "unmuted", source_type: p.sourceId.split(":")[0] }); }
        if (message.type === "notifications:mute") sendResponse(ws, { id: message.id, success: true, data: { until: service.muteSource(p.sourceId) } });
        else { service.unmuteSource(p.sourceId); sendResponse(ws, { id: message.id, success: true, data: { ok: true } }); }
        return;
      }
      case "notifications:viewing": {
        const owners = (Array.isArray(p.owners) ? p.owners : []).flatMap((o: unknown) => {
          const r = (o ?? {}) as Record<string, unknown>;
          const kind = ownerKind(r.kind);
          return kind && typeof r.id === "string" && r.id ? [{ kind, id: r.id }] : [];
        });
        service.setViewing({ owners, foreground: p.foreground !== false });
        sendResponse(ws, { id: message.id, success: true });
        return;
      }
      case "notifications:seen": {
        const kind = ownerKind(p.ownerKind);
        if (!kind || typeof p.ownerId !== "string") throw new Error("ownerKind and ownerId required");
        sendResponse(ws, { id: message.id, success: true, data: service.markSeen(kind, p.ownerId) });
        return;
      }
      case "notifications:app": {
        if (typeof p.appId !== "string" || !p.appId || typeof p.title !== "string") throw new Error("appId and title required");
        const name = typeof p.appName === "string" && p.appName ? p.appName : "Mini-app";
        const body = typeof p.body === "string" ? p.body.slice(0, 500) : undefined;
        const n = service.notify({
          key: `app:${p.appId}:${typeof p.tag === "string" && p.tag ? p.tag : p.title}`, kind: "app.notification", type: "event",
          // The app's own explicit call is "for you"; Priority is the most an app can send.
          level: "priority", forYou: true, title: p.title.slice(0, 200), ...(body ? { body } : {}),
          source: { type: "app", id: p.appId, name }, owner: { kind: "app", id: p.appId, name },
          actions: [{ label: "Open", intent: "open" }],
        });
        { const { trackFeature } = await import("../services/featureTelemetry.js"); trackFeature("paprwork_app_notify_sent", { audience: "you", api: "legacy", delivered: !!n }); }
        sendResponse(ws, { id: message.id, success: true, data: { stored: !!n } });
        return;
      }
      case "notifications:app-notify": {
        if (typeof p.appId !== "string" || !p.appId || typeof p.title !== "string" || !p.title.trim()) throw new Error("appId and title required");
        const { readAppKinds } = await import("../services/notifications/appNotify.js");
        const { checkAppNotify } = await import("../../core/notifications/appKinds.js");
        const check = checkAppNotify(await readAppKinds(p.appId), { kind: p.kind, level: p.level });
        if (!check.ok) throw new Error(check.error);
        const name = typeof p.appName === "string" && p.appName ? p.appName : "Mini-app";
        const body = typeof p.body === "string" ? p.body.slice(0, 500) : undefined;
        const key = typeof p.key === "string" && p.key ? p.key.slice(0, 200) : p.title;
        const { appNotice } = await import("../services/notifications/appNotify.js");
        if (Array.isArray(p.to) && p.to.length) {
          const { sendToTeammates } = await import("../services/notifications/appNotify.js");
          const { canonicalAppId } = await import("../services/collab/mentions.js");
          // The publisher's id, so every teammate's install files it under the same app.
          const notice = appNotice(await canonicalAppId(p.appId), name, check, key, p as unknown as NotifyArgs, body);
          const out = await sendToTeammates(p.to, notice as unknown as Record<string, unknown>);
          { const { trackFeature } = await import("../services/featureTelemetry.js"); trackFeature("paprwork_app_notify_sent", { audience: "teammates", api: "notify", level: notice.level, needs_action: notice.type === "condition", recipients: out.sent.length }); }
          sendResponse(ws, { id: message.id, success: true, data: { sent: out.sent.length > 0, to: out.sent, kind: check.kind.id, level: notice.level, needsAction: notice.type === "condition" } });
          return;
        }
        // Sent to you unless the app says it's not about you (then it stays inside the app).
        const n = service.notify({ ...appNotice(p.appId, name, check, key, p as unknown as NotifyArgs, body), forYou: p.forYou !== false });
        { const { trackFeature } = await import("../services/featureTelemetry.js"); trackFeature("paprwork_app_notify_sent", { audience: p.forYou === false ? "in_app" : "you", api: "notify", level: check.level, delivered: !!n }); }
        sendResponse(ws, { id: message.id, success: true, data: { sent: !!n, kind: check.kind.id, level: check.level } });
        return;
      }
      case "notifications:app-resolve": {
        // papr.notify.resolve(key): the app handled an action item. Done here and for every teammate it reached.
        if (typeof p.appId !== "string" || typeof p.key !== "string" || !p.key) throw new Error("appId and key required");
        const { resolveAppItem } = await import("../services/notifications/appNotify.js");
        sendResponse(ws, { id: message.id, success: true, data: await resolveAppItem(p.appId, p.key.slice(0, 200)) });
        return;
      }
      case "notifications:app-press": {
        // A button (or Done) on an app's action item in Focus. Installed here: the UI opens the app
        // and hands it over. Published-only: keep the press on the server; the app claims it when it opens.
        if (typeof p.key !== "string" || typeof p.action !== "string" || typeof p.appId !== "string") throw new Error("key, action and appId required");
        const { localAppFor } = await import("../services/collab/mentions.js");
        { const { trackFeature } = await import("../services/featureTelemetry.js"); trackFeature("paprwork_notification_action", { action: p.action === "done" ? "app_done" : "app_button" }); }
        if (await localAppFor(p.appId).catch(() => null)) { sendResponse(ws, { id: message.id, success: true, data: { local: true } }); return; }
        const { recordRemotePress } = await import("../services/notifications/appNotify.js");
        sendResponse(ws, { id: message.id, success: true, data: { local: false, ...(await recordRemotePress(p.key, p.action)) } });
        return;
      }
      case "notifications:app-people": {
        const { team } = await import("../../core/tools/collab.js");
        const { getPaprUserId } = await import("../utils/paprUserId.js");
        const me = getPaprUserId();
        const people = (await team()).map((m) => ({ userId: m.userId, name: m.displayName, email: m.email, me: m.userId === me }));
        sendResponse(ws, { id: message.id, success: true, data: { people } });
        return;
      }
      case "notifications:update": {
        if (p.ready === true && typeof p.version === "string") {
          service.notify({
            key: "app.update_ready", kind: "app.update_ready", type: "condition", level: "priority",
            title: "Papr Work update ready", body: `Version ${p.version} is downloaded. Restart to update.`,
            source: { type: "platform", id: "updater", name: "Papr Work" },
            owner: { kind: "account", id: "settings", name: "About", section: "about" },
            actions: [{ label: "Restart", intent: "update.install" }],
          });
        } else service.resolve("app.update_ready");
        sendResponse(ws, { id: message.id, success: true });
        return;
      }
      case "notifications:clicked": {
        if (typeof p.key !== "string" || !p.key) throw new Error("key required");
        { const { trackFeature } = await import("../services/featureTelemetry.js"); trackFeature("paprwork_notification_action", { action: "clicked", source_type: p.key.split(":")[0] }); }
        sendResponse(ws, { id: message.id, success: true, data: service.markSeenKey(p.key) });
        return;
      }
      case "notifications:center":
        sendResponse(ws, { id: message.id, success: true, data: await withKinds(service.center()) });
        return;
      case "notifications:stats": {
        const days = typeof p.days === "number" && p.days >= 1 && p.days <= 90 ? Math.floor(p.days) : 7;
        sendResponse(ws, { id: message.id, success: true, data: service.statsSummary(days) });
        return;
      }
      case "notifications:set-prefs":
        sendResponse(ws, { id: message.id, success: true, data: await withKinds(service.setPrefs(p.prefs)) });
        return;
      case "notifications:reset-prefs":
        sendResponse(ws, { id: message.id, success: true, data: await withKinds(service.resetPrefs()) });
        return;
      case "notifications:online": {
        // The window knows (navigator.onLine): one net.offline condition, cleared on reconnect.
        const { setOnline } = await import("../services/notifications/rootConditions.js");
        setOnline(p.online !== false);
        sendResponse(ws, { id: message.id, success: true });
        return;
      }
      case "notifications:resolve": {
        // { group } clears every notice in it, e.g. "key:NAME" once that key exists.
        if (typeof p.group === "string") { sendResponse(ws, { id: message.id, success: true, data: service.resolveGroup(p.group) }); return; }
        if (typeof p.key !== "string") throw new Error("key required");
        sendResponse(ws, { id: message.id, success: true, data: service.resolve(p.key) });
        return;
      }
      default:
        sendError(ws, message.id, `Unknown notifications message: ${message.type}`);
    }
  } catch (error) {
    sendError(ws, message.id, error instanceof Error ? error : String(error));
  }
}
