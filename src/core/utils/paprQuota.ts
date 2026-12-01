/**
 * Papr Memory quota / plan-limit detection and user-facing copy.
 * Used by gateway services, tools, and the renderer quota banner.
 */

/** Upgrades live in Papr Work Settings → Billing (deep link), not the developer dashboard. */
export const PAPR_USAGE_URL = "papr://billing";

export type PaprQuotaKind =
  | "operations"
  | "memories"
  | "storage"
  | "rate_limit"
  | "subscription"
  | "credits"
  | "unknown";

export type PaprQuotaSeverity = "warning" | "exceeded";

export interface PaprQuotaStatus {
  kind: PaprQuotaKind;
  severity: PaprQuotaSeverity;
  title: string;
  detail: string;
  suggestMeteredBilling: boolean;
  billingUrl: string;
  source?: string;
}

type QuotaListener = (status: PaprQuotaStatus) => void;

let quotaExceededListener: QuotaListener | null = null;

/** Set when Papr Memory returns a subscription block — stops cloud sync retries. */
let paprCloudPaused = false;
let cloudPauseChangedAt: string | null = null;
export function getPaprCloudPauseDiagnostics() {
  return { paused: paprCloudPaused, changedAt: cloudPauseChangedAt };
}

/** Gateway registers this at startup to broadcast quota events to the UI. */
export function setPaprQuotaExceededListener(listener: QuotaListener | null): void {
  quotaExceededListener = listener;
}

export function notifyPaprQuotaStatus(status: PaprQuotaStatus): void {
  quotaExceededListener?.(status);
}

export function isPaprCloudPaused(): boolean {
  return paprCloudPaused;
}

export function setPaprCloudPaused(paused: boolean): void {
  if (paprCloudPaused !== paused) cloudPauseChangedAt = new Date().toISOString();
  paprCloudPaused = paused;
}

/**
 * Papr credits ran out (memory server 429 "Credit allowance used up").
 * Chats on the user's own model account must keep working, so the per-turn
 * Papr extras (Jev routing, memory search, chat sync) check this and step
 * aside instead of firing calls that will 429. Expires so a top-up is noticed
 * without a restart; any credits error re-arms it.
 */
const PAPR_CREDITS_OUT_TTL_MS = 10 * 60 * 1000;
let paprCreditsOutUntil = 0;

export function isPaprCreditsOut(now: number = Date.now()): boolean {
  return now < paprCreditsOutUntil;
}

export function setPaprCreditsOut(out: boolean, now: number = Date.now()): void {
  paprCreditsOutUntil = out ? now + PAPR_CREDITS_OUT_TTL_MS : 0;
}

/** Arms isPaprCreditsOut when `error` is a credits error. No UI notice. */
export function notePaprCreditsError(error: unknown): boolean {
  const status = parsePaprQuotaError(error);
  if (status?.kind !== "credits") return false;
  setPaprCreditsOut(true);
  return true;
}

export function isPaprSubscriptionBlockedMessage(message: string): boolean {
  const normalized = extractErrorMessage(message).trim();
  if (!normalized) return false;
  return SUBSCRIPTION_PATTERNS.some((pattern) => pattern.test(normalized));
}

const QUOTA_SIGNAL_PATTERNS = [
  /interaction limit/i,
  /mini interactions/i,
  /limit reached/i,
  /quota exceeded/i,
  /memory limit/i,
  /storage limit/i,
  /upgrade your plan/i,
  /enable metered billing/i,
  /manage your subscription/i,
  /dashboard\.papr\.ai/i,
  /operations limit/i,
  /memories limit/i,
];

// Credits billing (memory server 429 "Credit allowance used up"): out of credits,
// member over their monthly cap, or member waiting for admin approval.
const CREDITS_PATTERNS = [
  /credit allowance used up/i,
  /used your credits for this period/i,
  /monthly credits are used up/i,
  /usage limit as a member/i,
  /approve your usage/i,
];

const NON_QUOTA_403_PATTERNS = [
  /namespace/i,
  /not authorized/i,
  /access denied/i,
  /invalid api key/i,
  /authentication/i,
];

const SUBSCRIPTION_PATTERNS = [
  /no active subscription/i,
  /start your free trial/i,
  /begin using papr/i,
];

function looksLikeTechnicalPayload(message: string): boolean {
  const trimmed = message.trim();
  return (
    /^\d{3}\s*[\[{]/.test(trimmed) ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    /"code"\s*:\s*\d{3}/.test(trimmed) ||
    /"status"\s*:\s*"error"/.test(trimmed)
  );
}

function extractJsonStringField(raw: string, field: string): string | undefined {
  const pattern = new RegExp(
    `"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`,
  );
  const match = raw.match(pattern);
  if (!match?.[1]) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1];
  }
}

function parseEmbeddedJsonMessage(message: string): string | undefined {
  const trimmed = message.trim();
  const jsonPart = trimmed.replace(/^\d{3}\s*/, "");
  if (!jsonPart.startsWith("{") && !jsonPart.startsWith("[")) return undefined;

  try {
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
    const details = parsed.details;
    if (details && typeof details === "object") {
      const detailRecord = details as Record<string, unknown>;
      if (typeof detailRecord.message === "string" && detailRecord.message.trim()) {
        return detailRecord.message.trim();
      }
      if (typeof detailRecord.error === "string" && detailRecord.error.trim()) {
        return detailRecord.error.trim();
      }
    }
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return parsed.detail.trim();
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    const partialDetail = extractJsonStringField(jsonPart, "detail");
    if (partialDetail?.trim()) return partialDetail.trim();
    const partialMessage = extractJsonStringField(jsonPart, "message");
    if (partialMessage?.trim()) return partialMessage.trim();
    const partialError = extractJsonStringField(jsonPart, "error");
    if (partialError?.trim()) return partialError.trim();
    return undefined;
  }
  return undefined;
}

function extractNestedMessage(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as Record<string, unknown>;
  const body = record.body;
  if (body && typeof body === "object") {
    const bodyRecord = body as Record<string, unknown>;
    if (typeof bodyRecord.message === "string" && bodyRecord.message.trim()) {
      return bodyRecord.message;
    }
    if (typeof bodyRecord.error === "string" && bodyRecord.error.trim()) {
      return bodyRecord.error;
    }
  }
  for (const key of ["message", "error", "detail"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

export function extractErrorMessage(error: unknown): string {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? (extractNestedMessage(error) ?? error.message)
        : error && typeof error === "object"
          ? extractNestedMessage(error)
          : String(error ?? "");

  if (typeof raw !== "string" || !raw.trim()) return "";
  const embedded = parseEmbeddedJsonMessage(raw);
  return embedded ?? raw;
}

function isLikelyQuotaMessage(message: string): boolean {
  const normalized = message.trim();
  if (!normalized) return false;
  if (CREDITS_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  if (SUBSCRIPTION_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }
  if (NON_QUOTA_403_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return QUOTA_SIGNAL_PATTERNS.some((pattern) => pattern.test(normalized));
  }
  return QUOTA_SIGNAL_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isPaprQuotaError(error: unknown): boolean {
  if (!error) return false;

  const message = extractErrorMessage(error);
  if (isLikelyQuotaMessage(message)) return true;

  if (error && typeof error === "object") {
    const name = (error as { name?: string }).name;
    const status = (error as { status?: number }).status;
    if (
      (name === "PermissionDeniedError" || name === "RateLimitError") &&
      (status === 403 || status === 429)
    ) {
      return isLikelyQuotaMessage(message) || /upgrade|limit|quota|metered/i.test(message);
    }
  }

  return false;
}

function defaultDetail(kind: PaprQuotaKind): string {
  switch (kind) {
    case "memories":
      return "You've reached your plan's memory count limit.";
    case "storage":
      return "You've reached your plan's storage limit.";
    case "operations":
      return "You've used your monthly Papr Memory operations allowance.";
    case "rate_limit":
      return "Papr Memory is rate-limiting requests on your account.";
    case "subscription":
      return "Papr Cloud features paused. Local chat works.";
    case "credits":
      return "You've used your credits for this period. Upgrade the plan, or buy more credits, to keep going.";
    default:
      return "Your Papr Memory plan limit has been reached.";
  }
}

function creditsTitle(message: string): string {
  if (/usage limit as a member/i.test(message)) return "Monthly usage limit reached";
  if (/approve your usage/i.test(message)) return "Waiting for admin approval";
  return "Out of credits";
}

function titleForKind(kind: PaprQuotaKind): string {
  switch (kind) {
    case "memories":
      return "Memory limit reached";
    case "storage":
      return "Storage limit reached";
    case "operations":
      return "Operations limit reached";
    case "rate_limit":
      return "Papr Memory rate limited";
    case "subscription":
      return "Subscription cancelled.";
    case "credits":
      return "Out of credits";
    default:
      return "Papr Memory limit reached";
  }
}

function classifyKind(message: string): PaprQuotaKind {
  if (CREDITS_PATTERNS.some((pattern) => pattern.test(message))) return "credits";
  if (SUBSCRIPTION_PATTERNS.some((pattern) => pattern.test(message))) {
    return "subscription";
  }
  if (/storage/i.test(message)) return "storage";
  if (/memory count|memories limit|memory limit|active memories/i.test(message)) {
    return "memories";
  }
  if (/interaction|operations limit|operation cost|mini interactions/i.test(message)) {
    return "operations";
  }
  if (/rate limit|too many requests|429/i.test(message)) return "rate_limit";
  return "unknown";
}

function friendlyDetail(rawMessage: string, kind: PaprQuotaKind): string {
  if (kind === "subscription") {
    return defaultDetail("subscription");
  }

  if (
    !looksLikeTechnicalPayload(rawMessage) &&
    rawMessage.length > 0 &&
    rawMessage.length < 200 &&
    !rawMessage.includes("dashboard.papr.ai")
  ) {
    return rawMessage;
  }

  if (kind === "unknown") {
    return `${defaultDetail(kind)} Open Settings → Billing to upgrade your plan.`;
  }

  return `${defaultDetail(kind)} Open Settings → Billing to upgrade.`;
}

export function parsePaprQuotaError(
  error: unknown,
  source?: string,
): PaprQuotaStatus | null {
  if (!isPaprQuotaError(error)) return null;

  const rawMessage = extractErrorMessage(error).trim();
  const kind = classifyKind(rawMessage);
  const suggestMeteredBilling =
    kind !== "subscription" &&
    kind !== "credits" &&
    (/metered billing/i.test(rawMessage) ||
      kind === "operations" ||
      kind === "unknown");

  const detail = friendlyDetail(rawMessage, kind);

  return {
    kind,
    severity: "exceeded",
    title: kind === "credits" ? creditsTitle(rawMessage) : titleForKind(kind),
    detail,
    suggestMeteredBilling,
    billingUrl: PAPR_USAGE_URL,
    source,
  };
}

export function formatPaprQuotaMessage(status: PaprQuotaStatus): string {
  return `${status.title} ${status.detail}`;
}

export function reportPaprQuotaError(
  error: unknown,
  source: string,
): PaprQuotaStatus | null {
  const status = parsePaprQuotaError(error, source);
  if (!status) return null;
  if (status.kind === "subscription") {
    setPaprCloudPaused(true);
  }
  if (status.kind === "credits") {
    setPaprCreditsOut(true);
  }
  notifyPaprQuotaStatus(status);
  return status;
}

/** User-facing publish failure copy from a cloud API response body. */
export function formatCloudPublishFailureMessage(
  body: string,
  status: number,
): string {
  const wrapped = new Error(`${status} ${body}`);
  const quota = parsePaprQuotaError(wrapped, "cloud-publish");
  if (quota) {
    return formatPaprQuotaMessage(quota);
  }

  const embedded = parseEmbeddedJsonMessage(`${status} ${body}`);
  if (embedded && !looksLikeTechnicalPayload(embedded)) {
    return embedded;
  }

  const trimmed = body.trim();
  if (trimmed) {
    return `Cloud publish failed (${status}): ${trimmed.slice(0, 400)}`;
  }
  return `Cloud publish failed (${status})`;
}
