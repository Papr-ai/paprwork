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
 *   notifications:update   → update downloaded (ready) or gone (anything else); a platform condition
 *   notifications:clicked  → you clicked its OS notification (events done, conditions seen)
 *   notifications:center / set-prefs / reset-prefs → Settings → Notifications
 *   notifications:stats    → how much reached you in the last N days (counts only)
 */
import type { WebSocket } from "ws";
import type { WSMessage } from "./index.js";
import { sendError, sendResponse } from "./index.js";
import { getNoticeService } from "../services/notifications/NoticeService.js";
import type { NoticeOwnerKind } from "../../core/types/notices.js";

const OWNER_KINDS = new Set<NoticeOwnerKind>(["chat", "app", "account"]);

function ownerKind(v: unknown): NoticeOwnerKind | undefined {
  return typeof v === "string" && OWNER_KINDS.has(v as NoticeOwnerKind) ? (v as NoticeOwnerKind) : undefined;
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
        if (Array.isArray(p.to) && p.to.length) {
          const { sendToTeammates } = await import("../services/notifications/appNotify.js");
          const { canonicalAppId } = await import("../services/collab/mentions.js");
          // The publisher's id, so every teammate's install files it under the same app.
          const appKey = await canonicalAppId(p.appId);
          // An action item ({ action }) is an ask: it goes through mentions, so it lands in their Focus
          // (Needs you, with I'm on it / Can't / Later) and in your Waiting on until they answer.
          const action = p.action as { title?: unknown; due?: unknown } | undefined;
          if (action && typeof action === "object") {
            const { askTeammates } = await import("../services/notifications/appNotify.js");
            const out = await askTeammates(p.to, {
              text: body ? `${p.title.slice(0, 200)}\n\n${body}` : p.title.slice(0, 200),
              action: { title: typeof action.title === "string" && action.title.trim() ? action.title.slice(0, 200) : p.title.slice(0, 200),
                due: typeof action.due === "string" ? action.due.slice(0, 10) : null },
              context: { appId: p.appId, appName: name },
            });
            sendResponse(ws, { id: message.id, success: true, data: { sent: out.length > 0, to: out, kind: check.kind.id, ask: true } });
            return;
          }
          const out = await sendToTeammates(p.to, {
            key: `app:${appKey}:${check.kind.id}:${key}`, kind: check.kind.id, type: "event", level: check.level,
            title: p.title.slice(0, 200), ...(body ? { body } : {}),
            source: { type: "app", id: appKey, name }, owner: { kind: "app", id: appKey, name },
            actions: [{ label: "Open", intent: "open" }],
          });
          sendResponse(ws, { id: message.id, success: true, data: { sent: out.sent.length > 0, to: out.sent, kind: check.kind.id, level: check.level } });
          return;
        }
        const n = service.notify({
          key: `app:${p.appId}:${check.kind.id}:${key}`, kind: check.kind.id, type: "event", level: check.level,
          // Sent to you unless the app says it's not about you (then it stays inside the app).
          forYou: p.forYou !== false, title: p.title.slice(0, 200), ...(body ? { body } : {}),
          source: { type: "app", id: p.appId, name }, owner: { kind: "app", id: p.appId, name },
          actions: [{ label: "Open", intent: "open" }],
        });
        sendResponse(ws, { id: message.id, success: true, data: { sent: !!n, kind: check.kind.id, level: check.level } });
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
        sendResponse(ws, { id: message.id, success: true, data: service.markSeenKey(p.key) });
        return;
      }
      case "notifications:center":
        sendResponse(ws, { id: message.id, success: true, data: service.center() });
        return;
      case "notifications:stats": {
        const days = typeof p.days === "number" && p.days >= 1 && p.days <= 90 ? Math.floor(p.days) : 7;
        sendResponse(ws, { id: message.id, success: true, data: service.statsSummary(days) });
        return;
      }
      case "notifications:set-prefs":
        sendResponse(ws, { id: message.id, success: true, data: service.setPrefs(p.prefs) });
        return;
      case "notifications:reset-prefs":
        sendResponse(ws, { id: message.id, success: true, data: service.resetPrefs() });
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
