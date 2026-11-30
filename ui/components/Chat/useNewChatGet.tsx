/**
 * Get from the new chat (paprwork#1179).
 *
 *   onGet(entry)       installed already -> open it beside this chat
 *                      otherwise -> "Get {app}" chip + editable prompt in the input
 *   wrapSend(send)     while a Get is pending, sending installs the app into this chat,
 *                      opens it on the right and sends Pen the setup message
 *   chip               the chip above the input (or "Installing…", or why it failed)
 *
 * A failure the person must fix (sign in, plan) throws so InputBar puts their text back.
 */

import { useCallback, useState, type RefObject } from "react";
import type { Artifact } from "../../stores/artifactsStore";
import type { InputBarRef } from "./InputBar";
import type { CommunityCatalogEntry } from "../../../src/core/types/communityCatalog";
import { getPrompt } from "../../utils/newChatHome";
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
        return;
      }
      usePendingGet.getState().set(chatId, entry);
      inputBarRef.current?.editText(getPrompt(entry));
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
  const chip = name ? (
    <div className="nch-chip-row">
      <div className="nch-chip" data-testid="get-chip">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
        </svg>
        <span>
          {installing ? "Installing " : "Get "}
          <b>{name}</b>
          {installing ? "…" : ""}
        </span>
        {!installing && (
          <button type="button" className="nch-chip__x" onClick={clear} aria-label="Don't install">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
            </svg>
          </button>
        )}
      </div>
      {error ? <p className="nch-chip-row__err" role="alert">{error}</p> : null}
    </div>
  ) : null;

  return { onGet, wrapSend, chip, installing: Boolean(installing) };
}
