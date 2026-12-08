/**
 * Ask User Card — Pen's ask_user question with tappable options (src/core/tools/askUser.ts).
 * Tapping an option sends it as the user's next message; they can also just type.
 */
import { useState } from "react";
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
}

export function AskUserCard({ data, chatId, open }: Props) {
  const [picked, setPicked] = useState<number | null>(null);
  const live = open && picked === null;
  const choose = (i: number) => {
    if (!live) return;
    setPicked(i);
    window.dispatchEvent(new CustomEvent("papr-onboarding-send", { detail: { message: data.options[i], chatId } }));
  };
  return (
    <div className="ask-user-card" role="group" aria-label="Pen's question">
      <p className="ask-user-q">{data.question}</p>
      {data.why ? <p className="ask-user-why">{data.why}</p> : null}
      <div className="ask-user-opts">
        {data.options.map((o, i) => (
          <button
            key={i}
            type="button"
            className={`ask-user-opt${i === picked ? " is-picked" : ""}`}
            disabled={!live}
            onClick={() => choose(i)}
          >
            <span>{o}</span>
            {i === data.recommended ? <em>Pen's pick</em> : null}
          </button>
        ))}
      </div>
      {live ? <p className="ask-user-hint">Or type your own answer.</p> : null}
    </div>
  );
}
