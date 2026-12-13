/**
 * Composer dock — whatever Pen is waiting on sits right on top of the composer, attached to it:
 * an open ask_user question, a request_key card, or a key-use approval. The thread keeps
 * the answered copies; the live one is always in view next to where the user types.
 */
import { useChatStore } from "../../stores/chatStore";
import { usePermissionStore } from "../../stores/permissionStore";
import type { ChatMessage } from "../../stores/chatStore";
import { AskUserCard, parseAskUser, type AskUserData } from "./AskUserCard";
import {
  KeyRequestCard,
  parseKeyRequestFromToolResult,
  saveRequestedKey,
  type KeyRequestData,
} from "./KeyRequestCard";
import { PermissionCard } from "./PermissionCard";
import { useCustomKeysStore } from "../../stores/customKeysStore";
import { useEffect } from "react";
import "./ComposerDock.css";

interface Waiting {
  ask: AskUserData | null;
  keys: KeyRequestData[];
}

/** The open ask_user / request_key calls on the chat's last message (latest wins). */
export function waitingOn(message: ChatMessage | undefined): Waiting {
  const none: Waiting = { ask: null, keys: [] };
  if (!message || message.role !== "assistant") return none;
  const calls: Array<{ name?: string; result?: unknown }> = [];
  (message.toolCalls ?? []).forEach((tc) =>
    calls.push({ name: tc.toolName ?? (tc as { name?: string }).name, result: tc.result }),
  );
  (message.sequence ?? []).forEach((it) => {
    if (it.type !== "tool" || typeof it.data !== "object") return;
    const t = it.data as { name?: string; output?: unknown };
    calls.push({ name: t.name, result: t.output });
  });
  let ask: AskUserData | null = null;
  const keys = new Map<string, KeyRequestData>();
  for (const c of calls) {
    if (!c.name || c.result === undefined || c.result === null) continue;
    if (c.name === "ask_user") ask = parseAskUser(c.result) ?? ask;
    if (c.name === "request_key") {
      const k = parseKeyRequestFromToolResult(c.name, c.result);
      if (k) keys.set(k.name, k);
    }
  }
  return { ask, keys: [...keys.values()].filter((k) => k.status === "awaiting_user_input") };
}

export function ComposerDock({ chatId }: { chatId: string }) {
  const last = useChatStore((s) => {
    const m = s.chatStates.get(chatId)?.messages;
    return m && m.length > 0 ? m[m.length - 1] : undefined;
  });
  // Key-use approvals belong to the chat whose turn asked; other chats never show them.
  const permission = usePermissionStore((s) => (s.activeRequest?.chatId === chatId ? s.activeRequest : null));
  const saved = useCustomKeysStore((s) => s.keys);
  const waiting = waitingOn(last);
  const ask = waiting.ask;
  // A key saved earlier (this card, Settings, another chat) is no longer waiting — e.g. after a reload.
  const keys = waiting.keys.filter((k) => !saved.some((s) => s.name === k.name));
  const anyKey = waiting.keys.length > 0;
  useEffect(() => {
    if (anyKey) void useCustomKeysStore.getState().loadKeys();
  }, [anyKey]);
  if (!permission && !ask && keys.length === 0) return null;
  return (
    <div className="composer-dock" role="region" aria-label="Pen is waiting on you">
      {permission ? <PermissionCard /> : null}
      {keys.map((k) => (
        <KeyRequestCard
          key={`${last?.id}-${k.name}`}
          data={k}
          chatId={chatId}
          onSubmit={saveRequestedKey}
          onCancel={() => {}}
        />
      ))}
      {ask && !permission ? <AskUserCard key={last?.id} data={ask} chatId={chatId} open docked /> : null}
    </div>
  );
}
