/**
 * A cloud run whose Claude/ChatGPT/Gemini sign-in the provider refused.
 *
 * Vault copies of subscription tokens go stale when the desktop is off for a
 * while or the user signed out elsewhere. Rather than failing the run, the
 * gateway finishes it on Papr credits (the run's Papr API key through the AI
 * proxy) and reports `llm-auth-expired` so memory can mark that token dead and
 * tell the person to reconnect (memory: services/llm_auth_expired.py).
 *
 * Only a refusal before the model produced anything switches: after output the
 * run already did work on the sign-in, and a retry would repeat it.
 */
import type { Provider } from "../../../core/types/agents.js";
import { isProviderAuthError } from "../../utils/autoProviderHealth.js";

export interface CloudRunAuth {
  apiKey: string;
  authType: "oauth" | "apiKey";
  usePaprProxy?: boolean;
}

let expiredProvider: Provider | null = null;

/** Credits to retry on when this refusal is an expired sign-in, else null. */
export function creditsAfterRefusedSignIn(input: {
  auth: { apiKey?: string; authType?: "oauth" | "apiKey"; usePaprProxy?: boolean };
  errorText: string;
  producedOutput: boolean;
  paprApiKey: string | undefined;
}): CloudRunAuth | null {
  if (process.env.GATEWAY_MODE !== "cloud_agent") return null;
  if (input.producedOutput) return null;
  if (input.auth.authType !== "oauth" || input.auth.usePaprProxy) return null;
  const paprApiKey = input.paprApiKey?.trim();
  if (!paprApiKey || !isProviderAuthError(input.errorText)) return null;
  return { apiKey: paprApiKey, authType: "apiKey", usePaprProxy: true };
}

export function markCloudRunSignInExpired(provider: Provider): void {
  expiredProvider = provider === "openai-codex" ? "openai" : provider;
  console.warn(
    `[CloudAgentAuth] ${expiredProvider} sign-in refused — finishing the run on Papr credits`,
  );
}

/** The provider whose sign-in expired during this run, once; clears it. */
export function drainCloudRunSignInExpired(): Provider | null {
  const provider = expiredProvider;
  expiredProvider = null;
  return provider;
}
