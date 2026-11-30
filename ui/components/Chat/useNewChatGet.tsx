/**
 * Get from the new chat (paprwork#1179).
 *
 *   onGet(entry)       installed already -> open it beside this chat, its pill in the input
 *                      otherwise -> icon + name pill in the input; send to install
 *   wrapSend(send)     while a Get is pending, sending installs the app into this chat,
 *                      opens it on the right and sends Pen the setup message
 *   pill / error       the pending Get pill for the input (or "Installing…"), and why it failed
 *
 * A failure the person must fix (sign in, plan) throws so InputBar puts their text back.
 */

import { useCallback, useState, type RefObject } from "react";
import { useArtifactsStore, type Artifact } from "../../stores/artifactsStore";
import type { InputBarRef } from "./InputBar";
import type { CommunityCatalogEntry } from "../../../src/core/types/communityCatalog";
import { DropGlyph } from "../Apps/HomeTiles";
import { installForChat, openAppBesideChat, usePendingGet } from "../../utils/newChatGet";

type Send = (message: string, context?: Artifact[]) => void | Promise<void>;

export function useNewChatGet(
  chatId: string,
  inputBarRef: RefObject<InputBarRef | null>,
  onInstalled?: () => void,
) {
  const pending = usePendingGet((s) => s.byChat[chatId]);
  const [installing, setInstalling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const onGet = useCallback(
    (entry: CommunityCatalogEntry, localAppId: string | null) => {
      setError(null);
      if (localAppId) {
        openAppBesideChat(chatId, localAppId, entry.name);
        addAppToContext(inputBarRef, localAppId);
        return;
      }
      usePendingGet.getState().set(chatId, entry);
      inputBarRef.current?.focus();
    },
    [chatId, inputBarRef],
  );

  const wrapSend = useCallback(
    (send: Send): Send =>
      async (message, context) => {
        const entry = usePendingGet.getState().byChat[chatId];
        if (!entry) return send(message, context);
        setError(null);
        setInstalling(entry.name);
        let out: Awaited<ReturnType<typeof installForChat>>;
        try {
          out = await installForChat(entry, message);
          if (out.kind === "user") {
            setError(out.error);
            throw new Error(out.error);
          }
          usePendingGet.getState().clear(chatId);
          if (out.kind === "installed") {
            openAppBesideChat(chatId, out.appId, out.title);
            onInstalled?.();
          }
        } finally {
          setInstalling(null);
        }
        // The install is over (done, or handed to Pen to fix): drop the chip first, so it
        // doesn't say "Installing…" for the whole of Pen's reply.
        await send(out.message, context);
      },
    [chatId, onInstalled],
  );

  const clear = useCallback(() => {
    usePendingGet.getState().clear(chatId);
    setError(null);
  }, [chatId]);

  const name = installing ?? pending?.name;
  // The pending Get sits with the other context pills (icon + name), so the person
  // (and Pen, once sent) can see what's in this message.
  const pill = name ? (
    <div className="context-pill context-pill--get" data-testid="get-chip">
      <span className="context-pill__icon">
        <DropGlyph icon={pending?.icon} title={name} size={16} />
      </span>
      <span className="context-pill__title">{installing ? `Installing ${name}…` : name}</span>
      {!installing && (
        <button type="button" className="context-pill__remove" onClick={clear} aria-label="Don't install">
          ×
        </button>
      )}
    </div>
  ) : null;

  return { onGet, wrapSend, pill, error, installing: Boolean(installing) };
}

/** Put an installed app in the input as an icon + name pill, so Pen gets it as context. */
export function addAppToContext(inputBarRef: RefObject<InputBarRef | null>, appId: string): void {
  const app = useArtifactsStore.getState().artifacts.find((a) => a.id === appId && a.type === "app");
  if (app) inputBarRef.current?.addContext(app);
}
