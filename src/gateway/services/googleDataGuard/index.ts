/**
 * Google data guard: decides whether Gmail/Drive content may reach the model
 * running this turn. Called before every Gmail/Drive tool call; a "no" pauses
 * the connector, never the chat.
 */
import { classifyGoogleDataRoute, type RouteInput } from "./policy.js";
import { checkTrainingCached, type TrainingStatus } from "./trainingCheck.js";

export { isGoogleDataServer } from "./policy.js";
export { chatHasGoogleData, markChatHasGoogleData } from "./googleDataChats.js";
export { clearTrainingCheckCache } from "./trainingCheck.js";

/** What the turn is running on. Set per turn in the tool context. */
export interface GoogleDataRouteContext extends RouteInput {
  /** OAuth access token for sign-in routes (config.apiKey). Never logged. */
  accessToken?: string;
}

export type GoogleDataDecision =
  | { allowed: true }
  | {
      allowed: false;
      /** Plain text for the model and the user. */
      message: string;
      /** Card the UI shows: fix the setting or sign in, then Recheck. */
      card: GoogleDataBlockCard;
    };

export interface GoogleDataBlockCard {
  type: "google_data_blocked";
  account?: "claude" | "chatgpt";
  reason: "training_on" | "cant_check" | "route";
  /** Where the user fixes it. */
  fixUrl?: string;
  fixLabel?: string;
  /** True when we need the user's sign-in before we can read the setting. */
  needsSignIn?: boolean;
  text: string;
}

const NAMES = { claude: "Claude", chatgpt: "ChatGPT" } as const;
const SETTINGS = {
  claude: { url: "https://claude.ai/settings/data-privacy-controls", label: "Help improve Claude" },
  chatgpt: { url: "https://chatgpt.com/#settings/DataControls", label: "Improve the model for everyone" },
} as const;

function blockedForTraining(account: "claude" | "chatgpt", status: TrainingStatus): GoogleDataDecision {
  const name = NAMES[account];
  const s = SETTINGS[account];
  if (status.state === "on") {
    const text = `Gmail and Drive are paused: ${name} trains on your chats. Turn off "${s.label}" to turn them back on.`;
    return {
      allowed: false,
      message: `${text} Gmail/Drive content was not sent to the model.`,
      card: { type: "google_data_blocked", account, reason: "training_on", fixUrl: s.url, fixLabel: s.label, text },
    };
  }
  const needsSignIn = status.state === "unknown" && status.needsSignIn === true;
  const text = needsSignIn
    ? account === "claude"
      ? `Gmail and Drive are paused. Sign in to Claude Code so we can confirm Claude won't train on that data.`
      : `Gmail and Drive are paused. Sign in to ${name} again so we can confirm it won't train on that data.`
    : `Gmail and Drive are paused: we couldn't confirm ${name} won't train on that data.`;
  return {
    allowed: false,
    message: `${text} Gmail/Drive content was not sent to the model.`,
    card: { type: "google_data_blocked", account, reason: "cant_check", fixUrl: s.url, fixLabel: s.label, needsSignIn, text },
  };
}

export async function decideGoogleDataAccess(ctx: GoogleDataRouteContext | undefined): Promise<GoogleDataDecision> {
  // No route context = not a model turn (mini-app /api/mcp/call, Python job):
  // the result goes to the user's own code, not to a model.
  if (!ctx) return { allowed: true };
  const route = classifyGoogleDataRoute(ctx);
  if (route.kind === "allowed") return { allowed: true };
  if (route.kind === "blocked") {
    const text = `${route.reason} Switch to a Papr model or your own API key.`;
    return {
      allowed: false,
      message: `${text} Gmail/Drive content was not sent to the model.`,
      card: { type: "google_data_blocked", reason: "route", text },
    };
  }
  if (!ctx.accessToken) return blockedForTraining(route.account, { state: "unknown", detail: "no token", needsSignIn: true });

  let opts: { accountId?: string; plan?: string | null } = {};
  if (route.account === "chatgpt") {
    const [{ readChatGptPlanType }, { extractChatGptAccountIdFromOAuthToken }] = await Promise.all([
      import("../../utils/chatgptPlan.js"),
      import("../../../core/utils/oauthTokenSanitize.js"),
    ]);
    opts = {
      plan: readChatGptPlanType(ctx.accessToken),
      accountId: extractChatGptAccountIdFromOAuthToken(ctx.accessToken),
    };
  }
  const status = await checkTrainingCached(route.account, ctx.accessToken, opts);
  return status.state === "off" ? { allowed: true } : blockedForTraining(route.account, status);
}
