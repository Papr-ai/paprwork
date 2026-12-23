/**
 * Recovery for a subscription token that was replaced mid-turn.
 *
 * Refreshing an OAuth access token makes the provider revoke the one it
 * replaces. A long agent turn resolved its token once, so after a background
 * refresh every further model call sends a revoked token and gets a 401.
 * Nothing in that error means the user's login is bad — the current token in
 * the store is fine — so the right response is to fetch it and retry once.
 */

export function isOAuthTokenRejection(err: unknown): boolean {
  if (err == null) return false;
  const record = typeof err === "object" ? (err as Record<string, unknown>) : {};
  if (record.statusCode === 401 || record.status === 401) return true;
  let text = "";
  try {
    text = typeof err === "string" ? err : JSON.stringify(err) + String(record.message ?? "");
  } catch {
    text = String(record.message ?? err);
  }
  if (/spend limit|usage limit|credit balance/i.test(text)) return false;
  return (
    /\b401\b/.test(text) ||
    /OAuth access token (has been revoked|is invalid|has expired)/i.test(text) ||
    // ChatGPT sign-in (chatgpt.com/backend-api) words an expired or rotated
    // token this way, with no 401 in the message pi-ai hands us.
    /authentication token (?:has been invalidated|is expired|has expired)/i.test(text) ||
    /authentication_error/.test(text)
  );
}

/**
 * Ask for the current token and install it on the live stream options.
 * Returns true only when a different token was found, so a genuinely dead
 * login falls through to the normal error instead of looping.
 */
/** Returns a usable token other than `rejected`, or null. */
export type RefreshAuth = (rejected?: string) => Promise<string | null>;

export async function adoptRefreshedToken(
  streamOptions: { apiKey: string },
  refreshAuth: RefreshAuth | undefined,
): Promise<boolean> {
  if (!refreshAuth) return false;
  try {
    const next = await refreshAuth(streamOptions.apiKey);
    if (!next || next === streamOptions.apiKey) return false;
    streamOptions.apiKey = next;
    return true;
  } catch {
    return false;
  }
}

/**
 * Open a model stream and, if its first answer is a token rejection, adopt the
 * current token and open it once more. Used by calls that build their own
 * request options (wrap-up, text-first retry) and so never see the live ones
 * the tool loop updates. A rejection that cannot be recovered is surfaced
 * unchanged, so the caller's existing error handling still applies.
 */
export async function* streamWithTokenRetry<E extends { type?: string }>(
  open: (options: Record<string, unknown>) => AsyncIterable<E>,
  options: Record<string, unknown>,
  refreshAuth?: RefreshAuth,
  /** Told the adopted token, so later calls built from older options use it. */
  onTokenAdopted?: (token: string) => void,
): AsyncGenerator<E> {
  let current = options;
  let retried = false;
  while (true) {
    let started = false;
    let swallowedEvent: E | undefined;
    let swallowedError: unknown;
    let rejected = false;
    try {
      for await (const event of open(current)) {
        if (
          !retried && !started && event.type === "error" &&
          isOAuthTokenRejection((event as { error?: unknown }).error ?? event)
        ) {
          swallowedEvent = event;
          rejected = true;
          break;
        }
        if (event.type !== "start") started = true;
        yield event;
      }
    } catch (err) {
      if (retried || started || !isOAuthTokenRejection(err)) throw err;
      swallowedError = err;
      rejected = true;
    }
    if (!rejected) return;
    retried = true;
    const next = { ...current } as Record<string, unknown> & { apiKey: string };
    if (!(await adoptRefreshedToken(next, refreshAuth))) {
      if (swallowedEvent) yield swallowedEvent;
      else throw swallowedError;
      return;
    }
    onTokenAdopted?.(next.apiKey);
    current = next;
  }
}

/**
 * Find a token to replace one the provider refused.
 *
 * Re-reading the store first is free and covers the common case (a background
 * refresh already landed). When the store still holds the refused token — it
 * was revoked without anything here renewing it, e.g. Claude Code renewed the
 * shared credential — ask for a renewal. Returning the refused token would
 * only buy the same 401 again, so that is reported as null.
 */
export async function resolveReplacementToken(args: {
  rejected?: string;
  reread: () => Promise<string | null>;
  renew: (rejected?: string) => Promise<string | null>;
}): Promise<string | null> {
  const stored = await args.reread().catch(() => null);
  if (stored && stored !== args.rejected) return stored;
  const renewed = await args.renew(args.rejected).catch(() => null);
  return renewed && renewed !== args.rejected ? renewed : null;
}
