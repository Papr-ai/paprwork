/**
 * Needs you + Waiting on, as data for the native Focus page. Builds the feed from the notice store and
 * the mention cards, and runs every action the page asks for (same ops the Home iframe used to send).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Notice } from "../../../src/core/types/notices";
import { hasFocusMode, isAppAction, isUrgent, laterUntil, muteEndLabel, noticeLabels, whenLabel } from "../../../src/core/notifications/needsYou";
import { sourceDef } from "../../../src/core/notifications/sources";
import { promiseLabel } from "../../../src/core/collab/promised";
import { gateway } from "../../src/lib/gateway";
import { loadTeammates } from "../Chat/MentionMenu";
import { findTeammate, type Teammate } from "../Chat/mentionText";
import { toEmail } from "../../../src/core/collab/who";
import { openNoticeOwner } from "../../stores/noticeOs";
import { appKeyOf, deliverAppNoticeAction } from "../../utils/deliverAppNoticeAction";
import { ensureSettingsTab } from "../../lib/ensureSettingsTab";
import { useTabStore } from "../../stores/tabStore";
import type { FeedAsk } from "./page/asks";
import { useAskStore, startAskSync } from "../../stores/askStore";
import { needsToday } from "../../../src/core/notifications/needsToday";
import { dueTag } from "../../../src/core/collab/dueTag";
import { bringBack, closeNotice, muteSource, putOff, reopenNotice, setFocusMode, turnOffType, unmuteSource, useNeedsYou } from "../../stores/useNeedsYou";

interface Card { itemId: string; fromName: string; text: string; suggestedReply: string; action: { title: string; due?: string | null } | null; status: string; sentReply?: string; promisedAt?: string | null }
interface Waiting { id: string; toName: string; toUserId?: string; toEmail?: string | null; title: string; due: string | null; blocks?: string | null; state: "asked" | "in_progress"; reply: string | null; replyAt: string | null; promisedAt: string | null; mine: { text: string; at: string } | null; nudgedAt: string | null; chatId: string | null; chatTitle: string | null; at: string }
type Ack = { ok: boolean; error?: string; toast?: { text: string; undo?: { op: string; args: Record<string, unknown> } } };

const mentionId = (n: Notice) => (n.kind === "mention" && n.key.startsWith("mention:") ? n.key.slice(8) : null);
const err = (r: { success: boolean; error?: unknown }) => (typeof r.error === "string" ? r.error : "Couldn't send. Try again.");

const peopleOf = (waiting: Waiting[], cards: Record<string, Card>): string[] =>
  [...new Set([...waiting.map((w) => w.toName), ...Object.values(cards).map((c) => c.fromName)].filter(Boolean))];

/** goal: the one of Your three Jev says this moves (null = none, undefined = not asked yet). */
function item(n: Notice, reason: string, card: Card | undefined, goal: string | null | undefined) {
  const l = noticeLabels(n);
  const id = mentionId(n);
  const took = !!card?.sentReply && card.status === "open";
  return {
    key: n.key, goal, urgent: isUrgent(n), title: card?.action?.title ?? n.title, body: card ? card.text : n.body ?? "",
    from: card?.fromName ?? n.owner.name, reason, action: (n.actions ?? []).find((a) => a.intent !== "open")?.label ?? n.actions?.[0]?.label ?? "Open",
    menu: { source: l.source, type: l.type, focus: hasFocusMode(l.sourceId), laterWhen: whenLabel(laterUntil()) },
    /** papr.notify({ needsAction }): the app's buttons, then Done. Pressing one opens the app and tells it. */
    /** Papr credits as a backup (proxyConsent.ts): the notice's own buttons answer it. */
    proxy: (n.actions ?? []).filter((a) => a.intent.startsWith("proxy:")).map((a) => ({ label: a.label, answer: a.intent.slice(6) })),
    app: isAppAction(n) ? { buttons: (n.actions ?? []).filter((a) => a.intent.startsWith("app:")).map((a) => ({ label: a.label, id: a.intent.slice(4) })),
      when: dueTag(n.due)?.text ?? "" } : null,
    mention: id ? { itemId: id, ready: !!card, took, draft: card?.suggestedReply ?? "",
      when: took && card?.promisedAt ? `you said ${promiseLabel(card.promisedAt)}` : dueTag(card?.action?.due)?.text ?? "" } : null,
  };
}

function buildFeed(needs: Notice[], reasons: Record<string, string>, later: Notice[], muted: { id: string; until: string | null }[],
  cards: Record<string, Card>, waiting: Waiting[], goals: Record<string, string | null>, team: Teammate[], serverAsks: FeedAsk[] | null = null) {
  // One rule for Pen's badge, Today and Tasks (core/notifications/needsToday): server asks reconciled with local notices.
  const t = needsToday(needs, later, serverAsks);
  const asks = serverAsks ?? [];
  needs = t.needs;
  const people = [...new Set([...peopleOf(waiting, cards), ...asks.map((a) => a.fromName)].filter(Boolean))];
  return {
    /** Every open ask to you where the move is yours, ranked by Pen + Jev (the server's order). */
    asks: asks.filter((a) => !a.theirs),
    /** Asks for Today: open, your move, not put off with Later. */
    todayAsks: t.asks,
    /** Need you today: Pen's badge and Today's "N need you". */
    count: t.count,
    /** Need you in total (Tasks): today's plus what you put off with Later. */
    total: t.total,
    /** Asks to you where you asked them something back: their turn, shown under Waiting on. */
    theirTurn: asks.filter((a) => a.theirs),
    needs: needs.map((n) => item(n, reasons[n.key] ?? "", cards[mentionId(n) ?? ""], goals[n.key])),
    later: later.map((n) => ({ key: n.key, title: n.title, when: whenLabel(n.laterUntil!) })),
    muted: muted.map((m) => ({ id: m.id, name: sourceDef(m.id)?.name ?? "This source", until: muteEndLabel(m.until as string) })),
    people,
    // Photos for the pills: name → https URL (initials when missing or it fails to load).
    avatars: Object.fromEntries(people.map((n) => [n, findTeammate(n, team)?.imageUrl]).filter(([, u]) => !!u)) as Record<string, string>,
    waiting: waiting.map((w) => ({ ...w, toEmail: w.toEmail ?? toEmail(w, team), promised: w.promisedAt ? promiseLabel(w.promisedAt) : null, late: !!w.promisedAt && Date.parse(w.promisedAt) < Date.now() })),
  };
}

export type FocusFeed = ReturnType<typeof buildFeed>;
export type FeedItem = FocusFeed["needs"][number];
export type FeedWaiting = FocusFeed["waiting"][number];
export type FocusAck = Ack;

export function useFocusFeed() {
  const { needs, reasons, later, muted } = useNeedsYou();
  const [cards, setCards] = useState<Record<string, Card>>({});
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [goals, setGoals] = useState<Record<string, string | null>>({});
  const [team, setTeam] = useState<Teammate[]>([]);
  const asks = useAskStore((s) => s.asks);
  useEffect(() => { startAskSync(); void loadTeammates().then(setTeam).catch(() => {}); }, []);
  const ids = needs.map(mentionId).filter((x): x is string => !!x).join(",");

  const loadCard = (itemId: string) => void gateway.send("collab:card", { itemId }).then((r) => {
    const c = r.success ? (r.data as { card: Card | null }).card : null;
    if (c) setCards((m) => ({ ...m, [itemId]: c }));
  }).catch(() => {});
  const loadAsks = () => void useAskStore.getState().load();
  const loadWaiting = () => void gateway.send("collab:waiting", {}).then((r) => setWaiting(r.success ? (r.data as { waiting?: Waiting[] }).waiting ?? [] : [])).catch(() => {});

  useEffect(() => { ids.split(",").filter(Boolean).forEach(loadCard); }, [ids]);
  // Goal chips: Jev tags each item with the one of Your three it moves (cached server-side per text).
  const goalAsk = JSON.stringify(needs.map((n) => { const c = cards[mentionId(n) ?? ""]; return { key: n.key, text: [c?.action?.title ?? n.title, c?.text ?? n.body ?? ""].filter(Boolean).join(" — ") }; }));
  useEffect(() => {
    const items = JSON.parse(goalAsk) as { key: string; text: string }[];
    if (!items.length) return;
    let live = true;
    void gateway.send("collab:goals", { items }).then((r) => {
      if (!live || !r.success) return;
      const g = (r.data as { goals?: Record<string, { title: string } | null> }).goals ?? {};
      setGoals((m) => ({ ...m, ...Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v?.title ?? null])) }));
    }).catch(() => {});
    return () => { live = false; };
  }, [goalAsk]);
  useEffect(() => {
    loadWaiting(); loadAsks();
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d?.type === "collab:mention" || d?.type === "notifications:changed") { loadWaiting(); loadAsks(); }
      if (d?.type === "collab:card" && d.data?.itemId) setCards((m) => ({ ...m, [d.data.itemId]: { ...m[d.data.itemId], ...d.data.card } }));
    };
    window.addEventListener("gateway-broadcast", on);
    const sw = () => { loadWaiting(); loadAsks(); };
    window.addEventListener("papr-workspace-switch-complete", sw);
    const vis = () => { if (!document.hidden) sw(); };
    document.addEventListener("visibilitychange", vis);
    return () => { window.removeEventListener("gateway-broadcast", on); window.removeEventListener("papr-workspace-switch-complete", sw); document.removeEventListener("visibilitychange", vis); };
  }, []);

  const feed = useMemo(() => buildFeed(needs, reasons, later, muted, cards, waiting, goals, team, asks), [needs, reasons, later, muted, cards, waiting, goals, team, asks]);

  const byKey = useRef(new Map<string, Notice>());
  byKey.current = new Map([...needs, ...later].map((n) => [n.key, n]));

  const run = useCallback(async (op: string, a: Record<string, unknown>): Promise<Ack> => {
      const n = typeof a.key === "string" ? byKey.current.get(a.key) : undefined;
      const l = n ? noticeLabels(n) : null;
      switch (op) {
        case "open": {
          if (n) { openNoticeOwner(n.owner, n.key); return { ok: true }; }
          if (typeof a.chatId !== "string") break; // an ask with no notice here (e.g. Later'd): open its chat
          const { tabs, createTab, switchToTab } = useTabStore.getState();
          const t = tabs.find((x) => x.type === "chat" && x.entityId === a.chatId);
          switchToTab(t?.id ?? createTab("chat", a.chatId, "Chat"));
          return { ok: true };
        }
        case "app-action": {
          // A button on an app's action item, or "done": open the app and hand it the press.
          if (!n || n.owner.kind !== "app") break;
          const action = String(a.action ?? "");
          const press = await gateway.send("notifications:app-press", { key: n.key, action, appId: n.owner.id }).catch(() => null);
          const where = press?.success ? (press.data as { local?: boolean; recorded?: boolean; error?: string }) : { local: true };
          if (where.local !== false) {
            openNoticeOwner(n.owner, n.key);
            deliverAppNoticeAction(n.owner.id, { key: appKeyOf(n.key, n.source.id, n.kind), kind: n.kind, action });
          }
          if (action === "done") await gateway.send("notifications:resolve", { key: n.key }).catch(() => null);
          if (where.local === false && !where.recorded && action !== "done") return { ok: false, toast: { text: where.error ?? `Couldn't reach ${n.owner.name}` } };
          // Published-only app: it runs the press next time it's open (the item stays until it resolves it).
          const name = n.owner.name || n.source.name || "the app";
          return { ok: true, toast: action === "done" ? { text: "Marked done" } : where.local === false ? { text: `Sent to ${name}` } : undefined };
        }
        case "proxy-consent": {
          const answer = a.answer === "allow" ? "allow" : "block";
          const r = await gateway.send("notifications:proxy-consent", { answer }).catch((e: Error) => ({ success: false, error: e.message }));
          return r.success ? { ok: true, toast: { text: answer === "allow" ? "Papr credits on as a backup" : "Papr credits off as a backup" } } : { ok: false, error: err(r) };
        }
        case "later": if (!n) break; await putOff(n.key); return { ok: true, toast: { text: `Back ${whenLabel(laterUntil())}`, undo: { op: "unlater", args: { key: n.key } } } };
        case "unlater": await bringBack(String(a.key)); return { ok: true };
        // Close: done or not needed. Gone from Focus on every device; Undo brings it back.
        case "close": if (!n || isUrgent(n)) break; await closeNotice(n.key); return { ok: true, toast: { text: "Closed", undo: { op: "reopen", args: { key: n.key } } } };
        case "reopen": await reopenNotice(String(a.key)); return { ok: true };
        case "mute": { if (!l) break; const r = await muteSource(l.sourceId);
          return { ok: true, toast: { text: `${l.source} muted until ${r?.until ? muteEndLabel(r.until) : "in an hour"}`, undo: { op: "unmute", args: { sourceId: l.sourceId } } } }; }
        case "unmute": await unmuteSource(String(a.sourceId)); return { ok: true };
        case "focus": { if (!l) break; const always = a.mode === "always"; await setFocusMode(l.sourceId, always ? "always" : "never");
          return { ok: true, toast: { text: always ? `${l.source} always shows in Focus` : `${l.source} stays as dots`, undo: { op: "focus-reset", args: { sourceId: l.sourceId } } } }; }
        case "focus-reset": await setFocusMode(String(a.sourceId), "pen"); return { ok: true };
        case "turnoff": if (!l) break; await turnOffType(l.sourceId, l.typeId); return { ok: true };
        case "settings": ensureSettingsTab({ section: "notifications" }); return { ok: true };
        case "answer": {
          const r = await gateway.send("collab:answer", { itemId: a.itemId, status: a.status, reply: a.reply }).catch((e: Error) => ({ success: false, error: e.message }));
          if (r.success) { loadCard(String(a.itemId)); loadAsks(); }
          return r.success ? { ok: true } : { ok: false, error: err(r) };
        }
        case "followup": {
          const r = await gateway.send("collab:followup", { itemId: a.itemId, kind: a.kind, text: a.text }).catch((e: Error) => ({ success: false, error: e.message }));
          if (r.success) loadWaiting();
          return r.success ? { ok: true, toast: a.kind === "nudge" ? { text: `Nudged ${String(a.name ?? "")}`.trim() } : undefined } : { ok: false, error: err(r) };
        }
        case "chat": {
          if (typeof a.chatId !== "string") break;
          const { tabs, createTab, switchToTab } = useTabStore.getState();
          const t = tabs.find((x) => x.type === "chat" && x.entityId === a.chatId);
          switchToTab(t?.id ?? createTab("chat", a.chatId, typeof a.title === "string" ? a.title : "Chat"));
          return { ok: true };
        }
      }
      return { ok: false, error: "That item is gone. Refresh Focus." };
  }, []);
  return { feed, run };
}
