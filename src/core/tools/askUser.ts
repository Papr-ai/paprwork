/**
 * ask_user: Pen stops and asks the person one question with a few options.
 *
 * Used rarely. Pen decides by itself whenever it can; this is for the cases it truly can't
 * (something only the person has, a step that can't be undone or affects other people, or a
 * request that could mean very different things). At most twice per chat.
 *
 * The turn ends right after this call (AgentService stopWhen). Where the question shows:
 *   desktop          choice card in the chat (ui/components/Chat/AskUserCard.tsx)
 *   Claude/ChatGPT   build card + papr_build_status (memory marks the run needs_input)
 *   Pen SMS          texted as "question / 1. … 2. … / reply with a number or your own words"
 */
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

export const ASK_USER_TOOL_ID = "ask_user";
export const MAX_ASKS_PER_CHAT = 2;
/** A "run" for counting: asks within this window of each other in one chat (a build and its answers). */
export const ASK_WINDOW_MS = 2 * 60 * 60 * 1000;

const asked = new Map<string, number[]>();

const askUserSchema = z.object({
  question: z.string().min(3).max(300),
  options: z.array(z.string().min(1).max(80)).min(2).max(4),
  recommended: z.number().int().min(0).max(3).optional().describe("Index of your pick"),
  why: z.string().max(200).optional(),
});

export type AskUserInput = z.infer<typeof askUserSchema>;

/** Plain-text form for SMS and chat transcripts. */
export function formatAsk(a: AskUserInput): string {
  const opts = a.options.map((o, i) => `${i + 1}. ${o}${i === a.recommended ? " (my pick)" : ""}`);
  return `${a.question}\n\n${opts.join("\n")}\n\nJust reply with a number, or tell me in your own words.`;
}

export function resetAskUserCounts(): void {
  asked.clear();
}

export const askUserTool = createTool({
  id: ASK_USER_TOOL_ID,
  description:
    "Ask the person ONE question with 2-4 options shown as buttons; your turn ends. Use it instead of listing " +
    "choices in your reply. Rarely: only when no sensible default " +
    "exists (see Critical Rule 8). Max 2 per request. Write it for a non-technical person: everyday words, " +
    "no tech terms. They can always type their own answer, so don't add an 'other' option.",
  inputSchema: askUserSchema,
  execute: async (input) => {
    const args = ((input as { context?: AskUserInput }).context ?? input) as AskUserInput;
    const { getCurrentChatId } = await import("./context.js");
    const chatId = getCurrentChatId() || "default";
    const now = Date.now();
    const recent = (asked.get(chatId) ?? []).filter((t) => now - t < ASK_WINDOW_MS);
    const n = recent.length;
    if (n >= MAX_ASKS_PER_CHAT) {
      return {
        success: false,
        error: `You already asked ${MAX_ASKS_PER_CHAT} questions for this request.`,
        hint: "Decide yourself with the most sensible option, carry on, and say what you picked in your reply.",
      };
    }
    asked.set(chatId, [...recent, now]);
    const recommended =
      args.recommended !== undefined && args.recommended < args.options.length ? args.recommended : undefined;
    const ask = { ...args, recommended };
    return {
      success: true,
      data: { ...ask, text: formatAsk(ask), asksLeft: MAX_ASKS_PER_CHAT - n - 1 },
      hint: "The person sees your question and options. Stop now; don't write anything else this turn.",
    };
  },
});

export const askUserTools = [askUserTool];
