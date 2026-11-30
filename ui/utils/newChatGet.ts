/**
 * Get from the new chat (paprwork#1179): install a Community app into THIS chat.
 *
 * Clicking Get puts a "Get {app}" chip and an editable prompt in the input. Sending
 * installs the app, opens it beside this chat, and sends Pen the usual post-install
 * message (plus anything the person typed). No new chat is created.
 */

import { create } from "zustand";
import type { CommunityCatalogEntry } from "../../src/core/types/communityCatalog";
import { resolveOneInstallSelection } from "../../src/core/utils/cloudCatalogInstallPolicy";
import { useTabStore } from "../stores/tabStore";
import { isAppTabMergedWithChat } from "./appTabMerge";
import {
  buildPostInstallAgentMessage,
  installCloudCatalogApp,
  planCloudInstallFailureHandoff,
} from "./cloudCatalogInstall";
import { extraFromGetPrompt } from "./newChatHome";
import { trackEvent } from "../lib/telemetry";

interface PendingGetState {
  byChat: Record<string, CommunityCatalogEntry>;
  set: (chatId: string, entry: CommunityCatalogEntry) => void;
  clear: (chatId: string) => void;
}

export const usePendingGet = create<PendingGetState>((set) => ({
  byChat: {},
  set: (chatId, entry) => set((s) => ({ byChat: { ...s.byChat, [chatId]: entry } })),
  clear: (chatId) =>
    set((s) => {
      if (!s.byChat[chatId]) return s;
      const next = { ...s.byChat };
      delete next[chatId];
      return { byChat: next };
    }),
}));

/** Open an app on the right of this chat (same split as every install). */
export function openAppBesideChat(chatId: string, appId: string, title: string): void {
  openBesideChat(chatId, "app", appId, title);
}

/** Open an app or document on the right of this chat (clicking its pill in the input). */
export function openBesideChat(chatId: string, type: "app" | "document", id: string, title: string): void {
  const { createTab, createArtifactFromChat, getTab, switchToTab } = useTabStore.getState();
  const chatTabId = `chat-${chatId}`;
  const appTabId = `${type}-${id}`;
  if (!getTab(chatTabId)) {
    switchToTab(createTab(type, id, title));
    return;
  }
  if (!getTab(appTabId)) createTab(type, id, title);
  if (!isAppTabMergedWithChat(chatTabId, appTabId)) {
    createArtifactFromChat(chatTabId, appTabId, { autoSwitch: true });
  } else {
    switchToTab(chatTabId);
  }
}

export type GetOutcome =
  | { kind: "installed"; appId: string; title: string; message: string }
  /** Install failed in a way Pen can help with: send Pen this in the chat. */
  | { kind: "agent"; message: string }
  /** The person has to act first (sign in, plan, …): show this, keep the composer. */
  | { kind: "user"; error: string };

export async function installForChat(entry: CommunityCatalogEntry, sentText: string): Promise<GetOutcome> {
  const selection = resolveOneInstallSelection({
    catalogScope: "global",
    visibility: entry.visibility,
    codeInstallable: entry.codeInstallable,
  });
  const extra = extraFromGetPrompt(entry, sentText);
  const withExtra = (m: string) => (extra ? `${m}\n\nAlso: ${extra}` : m);
  try {
    const result = await installCloudCatalogApp(entry, selection, { catalogScope: "global" });
    if (!result.ok) {
      const plan = planCloudInstallFailureHandoff(entry, selection.mode, result);
      return plan.kind === "agent" ? { kind: "agent", message: withExtra(plan.agentMessage) } : { kind: "user", error: plan.message };
    }
    const body = result.data;
    const appId = body.app?.id;
    const title = body.app?.title ?? entry.name;
    trackEvent("paprwork_community_app_installed", { app_name: entry.name, app_id: entry.appId, from: "new_chat" } as Record<string, unknown>);
    const message = withExtra(
      buildPostInstallAgentMessage({
        appId: appId ?? "",
        appTitle: title,
        mode: selection.mode,
        needsSeed: body.bootstrap?.needsSeed === true,
        catalogDescription: entry.description,
        requirements: body.requirements ?? entry.requirements,
        agentSetupMessage: body.agentSetupMessage,
      }),
    );
    if (!appId) return { kind: "agent", message };
    return { kind: "installed", appId, title, message };
  } catch (err) {
    const error = err instanceof Error ? err.message.slice(0, 240) : "Install failed";
    const plan = planCloudInstallFailureHandoff(entry, selection.mode, { ok: false, error });
    return plan.kind === "agent" ? { kind: "agent", message: withExtra(plan.agentMessage) } : { kind: "user", error: plan.message };
  }
}
