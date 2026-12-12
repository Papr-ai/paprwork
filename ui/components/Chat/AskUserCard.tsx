/**
 * Ask User Card — Pen's ask_user question with tappable options (src/core/tools/askUser.ts).
 * Drawn like the Focus / mention cards. While open it is docked on the composer (ComposerDock);
 * once answered the thread keeps a quiet read-only copy. Tapping an option sends it as the
 * user's next message; typing in the composer answers too.
 */
import { useState } from "react";
import "./MentionCard.css";
import "./AskUserCard.css";

export interface AskUserData {
  question: string;
  options: string[];
  recommended?: number;
  why?: string;
}

export function parseAskUser(result: unknown): AskUserData | null {
  try {
    const r = typeof result === "string" ? JSON.parse(result) : result;
    const d = (r as { data?: AskUserData })?.data;
    if (!d || typeof d.question !== "string" || !Array.isArray(d.options) || d.options.length < 2) return null;
    return { question: d.question, options: d.options.map(String).slice(0, 4), recommended: d.recommended, why: d.why };
  } catch {
    return null;
  }
}

interface Props {
  data: AskUserData;
  chatId?: string;
  /** False once the user has replied after this question: options become read-only. */
  open: boolean;
  /** Rendered in the composer dock (attached to the input). */
  docked?: boolean;
}

export function AskUserCard({ data, chatId, open, docked = false }: Props) {
  const [answer, setAnswer] = useState<string | null>(null);
  const live = open && answer === null;
  const send = (text: string) => {
    const t = text.trim();
    if (!live || !t) return;
    setAnswer(t);
    window.dispatchEvent(new CustomEvent("papr-onboarding-send", { detail: { message: t, chatId } }));
  };
  const cls = `mention-card ask-card${docked ? " is-docked" : ""}${live ? "" : " is-closed"}`;
  return (
    <section className={cls} role="group" aria-label="Pen's question">
      <header>
        <small>{live ? "Pen needs your call" : "Pen asked"}</small>
      </header>
      <h3>{data.question}</h3>
      {data.why ? <p className="mention-card__text">{data.why}</p> : null}
      <div className="ask-card__opts">
        {data.options.map((o, i) => (
          <button
            key={i}
            type="button"
            className={`ask-card__opt${o === answer ? " is-picked" : ""}${i === data.recommended ? " is-pick" : ""}`}
            disabled={!live}
            onClick={() => send(o)}
          >
            <i aria-hidden="true">{i + 1}</i>
            <span>{o}</span>
            {i === data.recommended ? <em className="mention-chip">Pen's pick</em> : null}
          </button>
        ))}
      </div>
      {live ? <p className="mention-card__next">Or type your own answer below.</p> : null}
    </section>
  );
}
