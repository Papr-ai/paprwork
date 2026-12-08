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
  const [answer, setAnswer] = useState<string | null>(null);
  const [other, setOther] = useState(false);
  const [draft, setDraft] = useState("");
  const live = open && answer === null;
  const send = (text: string) => {
    const t = text.trim();
    if (!live || !t) return;
    setAnswer(t);
    window.dispatchEvent(new CustomEvent("papr-onboarding-send", { detail: { message: t, chatId } }));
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
            className={`ask-user-opt${o === answer ? " is-picked" : ""}`}
            disabled={!live}
            onClick={() => send(o)}
          >
            <span>{o}</span>
            {i === data.recommended ? <em>Pen's pick</em> : null}
          </button>
        ))}
        {live && other ? (
          <form className="ask-user-other" onSubmit={(e) => { e.preventDefault(); send(draft); }}>
            <input autoFocus value={draft} maxLength={500} placeholder="Type your answer" onChange={(e) => setDraft(e.target.value)} />
            <button type="submit" disabled={!draft.trim()}>Send</button>
          </form>
        ) : live ? (
          <button type="button" className="ask-user-opt ask-user-else" onClick={() => setOther(true)}>
            <span>Something else…</span>
          </button>
        ) : answer && !data.options.includes(answer) ? (
          <p className="ask-user-hint">You answered: {answer}</p>
        ) : null}
      </div>
    </div>
  );
}
