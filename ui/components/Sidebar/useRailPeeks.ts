/**
 * useRailPeeks — builds the Chats / Apps / Docs peek groups from real data:
 * favorites become "Pinned", recency becomes "Recent". Nothing new is stored.
 * Rows also carry what "Organize by" needs: when (at), tab group, and people (from asks on that chat).
 */
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useChat } from "../../hooks/useChat";
import { useArtifacts } from "../../hooks/useArtifacts";
import { useTabs } from "../../hooks/useTabs";
import { isUserFacingChatId } from "../../utils/chatVisibility";
import { useAppActivity, useChatActivity, type ChatActivity } from "../Chat/chatActivity";
import type { Artifact } from "../../stores/artifactsStore";
import type { SidebarFavorite } from "./useSidebarFavorites";
import { useTabGroupStore } from "../../stores/tabGroupStore";
import { useAskStore } from "../../stores/askStore";
import { groupOf } from "../../lib/tabGroups";
import { relativeTime, type PeekGroup, type PeekRow } from "./RailPeek";

// The peek scrolls (header + footer stay put), so show a real list, not a teaser.
const RECENT_CHATS = 50;
const RECENT_ARTIFACTS = 30;

const time = (iso?: string): number => (iso ? new Date(iso).getTime() || 0 : 0);

interface Args {
  favorites: SidebarFavorite[];
  openFavorite: (fav: SidebarFavorite) => void;
  removeFavorite: (id: string) => void;
}

export function useRailPeeks({ favorites, openFavorite, removeFavorite }: Args) {
  const { chats, loadMessages, loadChats } = useChat();
  const activityOf = useChatActivity();
  const appActivityOf = useAppActivity();
  const { artifacts, loadArtifacts } = useArtifacts();
  const { createTab, switchToTab } = useTabs();
  const tabGroups = useTabGroupStore((s) => s.groups);
  const asks = useAskStore((s) => s.asks);
  // Tab groups key by tab id ("chat-<id>", "app-<id>", "document-<id>").
  const groupFor = useCallback((tabId: string) => {
    const g = groupOf(tabGroups, tabId);
    return g ? { name: g.name, color: g.color } : undefined;
  }, [tabGroups]);
  // People on a chat = whoever asked you something from it.
  const peopleByChat = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const a of asks ?? []) {
      if (!a.chatId || !a.fromName) continue;
      const list = m.get(a.chatId) ?? [];
      if (!list.includes(a.fromName)) m.set(a.chatId, [...list, a.fromName]);
    }
    return m;
  }, [asks]);

  useEffect(() => {
    void loadArtifacts();
  }, [loadArtifacts]);

  const pinnedRows = useCallback(
    (match: (f: SidebarFavorite) => boolean): PeekRow[] =>
      favorites.filter(match).map((f) => ({
        id: `fav-${f.id}`,
        title: f.title,
        activity: f.type === "app" ? appActivityOf(f.id) : activityOf(f.id.replace(/^chat-/, "")),
        onOpen: () => openFavorite(f),
        onRemove: () => removeFavorite(f.id),
      })),
    [favorites, activityOf, appActivityOf, openFavorite, removeFavorite],
  );

  const openArtifact = useCallback(
    (a: Artifact & { type: "app" | "document" }) =>
      switchToTab(createTab(a.type, a.id, a.title, a.icon ? { icon: a.icon } : {})),
    [createTab, switchToTab],
  );

  const chatGroups = useMemo<PeekGroup[]>(() => {
    // Favorited chats are stored by tab id ("chat-<id>"); compare on the bare chat id so a
    // pinned chat doesn't also show up under Recent.
    const pinnedIds = new Set(favorites.map((f) => f.id.replace(/^chat-/, "")));
    // A chat with a dot always makes the list, so the Chats icon never lights for a chat you can't find.
    const lit = (id: string) => (activityOf(id) === "needs" ? 2 : activityOf(id) === "done" ? 1 : 0);
    const recent = chats
      .filter((c) => isUserFacingChatId(c.id) && !pinnedIds.has(c.id))
      .sort((a, b) => lit(b.id) - lit(a.id) || time(b.updatedAt || b.createdAt) - time(a.updatedAt || a.createdAt))
      .slice(0, RECENT_CHATS)
      .map<PeekRow>((c) => ({
        id: c.id,
        title: c.title || "New Chat",
        sub: relativeTime(c.updatedAt || c.createdAt),
        at: c.updatedAt || c.createdAt,
        group: groupFor(`chat-${c.id}`),
        people: peopleByChat.get(c.id),
        activity: activityOf(c.id),
        onOpen: () => {
          void loadMessages(c.id);
          switchToTab(createTab("chat", c.id, c.title || "New Chat"));
        },
      }));
    // Anything favorited that isn't an app or doc (chats, jobs, settings) is pinned under Chats.
    const pinned = pinnedRows((f) => f.type !== "app" && f.type !== "document");
    return [
      { title: "Pinned", pinned: true, rows: pinned },
      { title: "Recent", rows: recent },
    ];
  }, [chats, activityOf, favorites, pinnedRows, loadMessages, createTab, switchToTab, groupFor, peopleByChat]);

  const artifactGroups = useCallback(
    (type: "app" | "document"): PeekGroup[] => {
      const appLit = (a: Artifact) => {
        const x = a.type === "app" ? appActivityOf(a.id) : undefined;
        return x === "needs" ? 2 : x === "done" ? 1 : 0;
      };
      const recent = artifacts
        .filter(
          (a): a is Artifact & { type: "app" | "document" } =>
            a.type === type && !a.favorite && a.status !== "archived" && !a.archived,
        )
        // An app with a dot (a proposal to review) always makes the list, like chats.
        .sort((a, b) => appLit(b) - appLit(a) || time(b.lastOpenedAt ?? b.updatedAt) - time(a.lastOpenedAt ?? a.updatedAt))
        .slice(0, RECENT_ARTIFACTS)
        .map<PeekRow>((a) => ({
          id: a.id,
          title: a.title,
          sub: relativeTime(a.lastOpenedAt ?? a.updatedAt),
          at: a.lastOpenedAt ?? a.updatedAt,
          group: groupFor(`${a.type}-${a.id}`),
          activity: a.type === "app" ? appActivityOf(a.id) : undefined,
          onOpen: () => openArtifact(a),
        }));
      return [
        { title: "Pinned", pinned: true, rows: pinnedRows((f) => f.type === type) },
        { title: "Recent", rows: recent },
      ];
    },
    [artifacts, pinnedRows, openArtifact, appActivityOf, groupFor],
  );

  const appGroups = useMemo(() => artifactGroups("app"), [artifactGroups]);
  const docGroups = useMemo(() => artifactGroups("document"), [artifactGroups]);
  // Same notices as the tab bar: blue if a chat needs you, green if a reply is new. Only chats in your
  // list count: a notice for a chat that isn't here (deleted, another workspace) never lights the icon.
  const chatsBadge = useMemo<"needs" | "done" | undefined>(() => {
    let best: ChatActivity;
    for (const c of chats) {
      if (!isUserFacingChatId(c.id)) continue;
      const a = activityOf(c.id);
      if (a === "needs") return "needs";
      if (a === "done") best = a;
    }
    return best === "done" ? "done" : undefined;
  }, [chats, activityOf]);

  // Apps icon: blue if an app has something waiting on you (a proposal to review), green for news.
  // Only apps in your list count, so the icon never lights for an app you can't find.
  const appsBadge = useMemo<"needs" | "done" | undefined>(() => {
    let best: ChatActivity;
    for (const a of artifacts) {
      if (a.type !== "app" || a.status === "archived" || a.archived) continue;
      const x = appActivityOf(a.id);
      if (x === "needs") return "needs";
      if (x === "done") best = x;
    }
    return best === "done" ? "done" : undefined;
  }, [artifacts, appActivityOf]);

  // Re-read the chat list when the Chats peek opens (throttled) so chats touched elsewhere —
  // other windows, jobs, sync — are there too, not only ones this window saw change.
  const lastRefresh = useRef(0);
  const refreshChats = useCallback(() => {
    const now = Date.now();
    if (now - lastRefresh.current < 15_000) return;
    lastRefresh.current = now;
    void loadChats(true);
  }, [loadChats]);

  return { chatGroups, appGroups, docGroups, chatsBadge, appsBadge, refreshChats };
}
