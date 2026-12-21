/** The models Pen can answer with on apps.papr.ai/chat (memory web_front.MODELS + OPENAI_MODELS), and the pick saved in this browser. */
import { CHAT_MODELS, type AIModel } from "../../constants/models";

const IDS = [
  "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-1", "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5",
  "gpt-5-6-sol", "gpt-5-6-terra", "gpt-5-6-luna", "gpt-5.5", "gpt-5.4-mini",
];
export const WEB_MODELS: AIModel[] = IDS.map((id) => CHAT_MODELS.find((m) => m.id === id)).filter((m): m is AIModel => Boolean(m));

const KEY = "papr-webchat-model";
export type Pick = { model: string; thinking: boolean };

export function loadPick(): Pick {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Pick>;
    return { model: WEB_MODELS.some((m) => m.id === p.model) ? p.model! : WEB_MODELS[0]?.id ?? IDS[0], thinking: p.thinking !== false };
  } catch {
    return { model: WEB_MODELS[0]?.id ?? IDS[0], thinking: true };
  }
}

export function savePick(p: Pick): Pick {
  try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* private mode: keep it for this page */ }
  return p;
}
