/**
 * Papr AI Proxy Provider
 *
 * Creates AI SDK provider instances that route through the Papr Memory proxy
 * (memory.papr.ai/v1/ai/{provider}/...) instead of directly to OpenAI/Anthropic/Google.
 *
 * This allows users without their own API keys to use LLMs via their Papr API key.
 * The proxy authenticates via X-API-Key header and forwards requests transparently.
 *
 * Usage:
 *   const model = createProxyModel("openai", "gpt-5.4", paprApiKey);
 *   // Works exactly like openai("gpt-5.4") but routes through Papr
 */

import type { LanguageModel } from "ai";
import {
  normalizeOpenAIModelId,
  normalizeGoogleModelId,
} from "./modelNormalizer.js";
import { normalizeZaiModelId } from "./zaiModel.js";
import { getPaprUserId } from "./paprUserId.js";

const PAPR_PROXY_BASE =
  process.env.PAPR_AI_PROXY_BASE_URL ||
  (process.env.PAPR_MEMORY_SERVER_URL
    ? `${process.env.PAPR_MEMORY_SERVER_URL.replace(/\/$/, "")}/v1/ai`
    : "https://memory.papr.ai/v1/ai");

/**
 * The workspace API key authenticates; X-Papr-User-Id names the person running
 * the chat or job so the proxy charges them, not whoever created the key. In a
 * cloud agent run getPaprUserId() is the run's user (PAPRWORK_TELEMETRY_PAPR_USER_ID).
 */
export function paprProxyHeaders(paprApiKey: string): Record<string, string> {
  const userId = getPaprUserId()?.trim();
  return userId
    ? { "X-API-Key": paprApiKey, "X-Papr-User-Id": userId }
    : { "X-API-Key": paprApiKey };
}

/**
 * Create an AI SDK LanguageModel that routes through the Papr proxy.
 */
export async function createProxyModel(
  provider: string,
  modelId: string,
  paprApiKey: string,
): Promise<LanguageModel> {
  const headers = paprProxyHeaders(paprApiKey);

  switch (provider) {
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic");
      const proxy = createAnthropic({
        baseURL: `${PAPR_PROXY_BASE}/anthropic`,
        apiKey: "papr-proxy", // Required by SDK but ignored by proxy
        headers,
      });
      return proxy(modelId) as LanguageModel;
    }

    case "openai":
    case "openai-codex": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      const proxy = createOpenAI({
        baseURL: `${PAPR_PROXY_BASE}/openai`,
        apiKey: "papr-proxy",
        headers,
      });
      const normalizedModel = normalizeOpenAIModelId(modelId);
      if (normalizedModel.startsWith("gpt-5") || normalizedModel === "gpt-6.3-astra") {
        return proxy.responses(normalizedModel) as LanguageModel;
      }
      return proxy(normalizedModel) as LanguageModel;
    }

    case "google": {
      const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
      const proxy = createGoogleGenerativeAI({
        baseURL: `${PAPR_PROXY_BASE}/google`,
        apiKey: "papr-proxy",
        headers,
      });
      return proxy(normalizeGoogleModelId(modelId)) as LanguageModel;
    }

    case "zai": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      const proxy = createOpenAI({
        baseURL: `${PAPR_PROXY_BASE}/zai`,
        apiKey: "papr-proxy",
        headers,
      });
      return proxy.chat(normalizeZaiModelId(modelId)) as LanguageModel;
    }

    case "groq": {
      const { createGroqChatModel } = await import("./groqProvider.js");
      const { normalizeGroqModelId } = await import("./groqModel.js");
      return createGroqChatModel(normalizeGroqModelId(modelId), {
        apiKey: "papr-proxy",
        baseURL: `${PAPR_PROXY_BASE}/groq`,
        headers,
      });
    }

    case "moonshot": {
      // Kimi runs through OpenRouter, not api.moonshot.ai: Moonshot's terms let it use
      // API content unless agreed otherwise in writing, and the proxy forces
      // data_collection=deny + zdr on every OpenRouter call (Google Limited Use).
      const { createOpenRouterChatModel } = await import("./openrouterModel.js");
      const { toOpenRouterKimiModelId } = await import("./moonshotModel.js");
      return createOpenRouterChatModel(toOpenRouterKimiModelId(modelId), {
        apiKey: "papr-proxy",
        baseURL: `${PAPR_PROXY_BASE}/openrouter`,
        headers,
        reasoning: { effort: "high" },
      });
    }

    case "openrouter": {
      const { createOpenRouterChatModel } = await import("./openrouterModel.js");
      return createOpenRouterChatModel(modelId, {
        apiKey: "papr-proxy",
        baseURL: `${PAPR_PROXY_BASE}/openrouter`,
        headers,
      });
    }

    default:
      throw new Error(`Papr proxy does not support provider: ${provider}`);
  }
}
