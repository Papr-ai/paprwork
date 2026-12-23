/**
 * Needs you, read from the notice store: the Focus list, the Later list, muted sources and the one
 * count on Pen. Same rules as the gateway (core/notifications/needsYou), so the count and the list agree.
 */
import { useMemo } from "react";
import { useNoticeStore } from "./noticeStore";
import { gateway } from "../src/lib/gateway";
import { focusReason, laterList, mutedSources, needsYou } from "../../src/core/notifications/needsYou";
import { typeKey, type FocusMode } from "../../src/core/notifications/prefs";
import { needsToday } from "../../src/core/notifications/needsToday";
import { useAskStore } from "./askStore";

export function useNeedsYou() {
  const notices = useNoticeStore((s) => s.notices);
  const prefs = useNoticeStore((s) => s.prefs);
  const tick = useNoticeStore((s) => s.tick);
  return useMemo(() => {
    const now = Date.now();
    const needs = needsYou(notices, prefs, now);
    /** Why each promoted item is here ("Waiting since yesterday"); empty when Focus is its home. */
    const reasons = Object.fromEntries(needs.map((n) => [n.key, focusReason(n, prefs, now) ?? ""]));
    return { needs, reasons, later: laterList(notices, now), muted: mutedSources(prefs, now) };
    // tick: recompute when a Later or mute runs out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notices, prefs, tick]);
}

/**
 * Needs you today, with asks reconciled against the server: Pen's badge and Today's "N need you".
 * Asks count once by id; an ask answered elsewhere drops out even if its notice hasn't cleared yet.
 */
export function useNeedsToday() {
  const base = useNeedsYou();
  const asks = useAskStore((s) => s.asks);
  return useMemo(() => ({ ...base, ...needsToday(base.needs, base.later, asks), allAsks: asks }), [base, asks]);
}

/** The count on Pen: the same number Today shows. */
export const useNeedsYouCount = () => useNeedsToday().count;

const send = (type: string, payload: Record<string, unknown>) =>
  gateway.send(type, payload).then((r) => (r.success ? (r.data as { until?: string | null }) : null)).catch(() => null);

export const putOff = (key: string) => send("notifications:later", { key });
export const bringBack = (key: string) => send("notifications:unlater", { key });
export const closeNotice = (key: string) => send("notifications:close", { key });
export const reopenNotice = (key: string) => send("notifications:reopen", { key });
export const muteSource = (sourceId: string) => send("notifications:mute", { sourceId });
export const unmuteSource = (sourceId: string) => send("notifications:unmute", { sourceId });
export const setFocusMode = (sourceId: string, focus: FocusMode) =>
  send("notifications:set-prefs", { prefs: { sources: { [sourceId]: { focus } } } });
export const turnOffType = (sourceId: string, typeId: string) =>
  send("notifications:set-prefs", { prefs: { types: { [typeKey(sourceId, typeId)]: false } } });
