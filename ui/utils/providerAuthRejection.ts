import type { Provider } from "../../src/core/types/agents";
import { CHAT_MODELS } from "../constants/models";

/**
 * Whether a stream error means the provider rejected our credentials, as
 * opposed to a rate limit, an overload, or a bad tool call.
 *
 * The gateway usually rewrites a 401 into "Invalid API key. Please check your
 * API key in Settings." before it reaches us, but the raw Anthropic body
 * ("OAuth access token is invalid.") reaches the renderer on some paths, so
 * both shapes are matched here.
 */
export function isProviderAuthRejection(rawError: string): boolean {
  // A spent allowance can share a status or error type with auth failure.
  // Rewriting those as "Invalid API key" is what sent people to re-create a
  // key that could not help.
  if (
    /spend limit|usage limit|credit balance is empty|retrying won't help/i.test(
      rawError,
    )
  ) {
    return false;
  }

  return (
    rawError.includes("Invalid API key") ||
    rawError.includes("invalid x-api-key") ||
    rawError.includes("authentication_error") ||
    rawError.includes("OAuth access token") ||
    /authentication token (?:has been invalidated|is expired|has expired)|try signing in again/i.test(rawError) ||
    rawError.includes("(401)")
  );
}

/**
 * Which provider a model belongs to. Used to attribute a rejection to the
 * account the user would go fix, since the error itself does not say.
 */
export function providerForModelId(
  modelId: string | undefined,
): Provider | undefined {
  if (!modelId) return undefined;
  return CHAT_MODELS.find((model) => model.id === modelId)?.provider;
}
