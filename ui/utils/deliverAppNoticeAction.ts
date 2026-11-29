/**
 * A button on an app's action item was pressed in Focus (or Done). Open the app and tell it, so it
 * can do the work and call papr.notify.resolve(key). The app may be mounting, so post a few times;
 * the SDK (papr.onNotificationAction) dedupes by nonce.
 */
import { HANDOFF_RETRY_MS } from "./deliverAppHandoff";

export function deliverAppNoticeAction(
  appId: string, a: { key: string; kind: string; action: string },
  deps: { doc?: Document; setTimeout?: (fn: () => void, ms: number) => unknown } = {},
): string {
  const doc = deps.doc ?? document;
  const later = deps.setTimeout ?? ((fn, ms) => window.setTimeout(fn, ms));
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const msg = { type: "papr-notice-action", nonce, key: a.key, kind: a.kind, action: a.action };
  const post = () =>
    doc.querySelectorAll<HTMLIFrameElement>(`iframe[title="mini-app-${CSS.escape(appId)}"]`).forEach((f) => {
      try { f.contentWindow?.postMessage(msg, "*"); } catch { /* detached frame */ }
    });
  for (const ms of HANDOFF_RETRY_MS) later(post, ms);
  return nonce;
}

/** The app's own key back from a notice key `app:{appId}:{kind}:{key}`. */
export const appKeyOf = (noticeKey: string, appId: string, kind: string) => {
  const pre = `app:${appId}:${kind}:`;
  return noticeKey.startsWith(pre) ? noticeKey.slice(pre.length) : noticeKey;
};
