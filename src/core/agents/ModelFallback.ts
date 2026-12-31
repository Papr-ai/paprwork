/**
 * Model fallback manager - Handles multi-provider fallback logic
 * Automatically retries with different models on failure
 */

import type { Provider, ModelInfo } from "../types/index.js";

interface FallbackConfig {
  maxRetries: number;
  retryableErrors: string[];
}

const DEFAULT_FALLBACK_CONFIG: FallbackConfig = {
  maxRetries: 3,
  retryableErrors: ["rate_limit", "timeout", "overloaded"],
};

/**
 * Available models by provider
 */
const AVAILABLE_MODELS: Record<Provider, ModelInfo[]> = {
  anthropic: [
    {
      id: "claude-haiku-4-5",
      name: "Claude Haiku 4.5",
      provider: "anthropic",
      contextWindow: 200000,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      provider: "anthropic",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      provider: "anthropic",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "claude-sonnet-5",
      name: "Claude Sonnet 5",
      provider: "anthropic",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "claude-opus-4-6",
      name: "Claude Opus 4.6",
      provider: "anthropic",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      provider: "anthropic",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "claude-opus-5",
      name: "Claude Opus 5",
      provider: "anthropic",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "claude-fable-5-1",
      name: "Claude Fable 5.1",
      provider: "anthropic",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "claude-fable-5-2",
      name: "Claude Fable 5.2",
      provider: "anthropic",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "claude-opus-4-5-thinking",
      name: "Claude Opus 4.5 (Extended Thinking)",
      provider: "anthropic",
      contextWindow: 200000,
      supportsThinking: true,
      supportsVision: true,
    },
  ],
  openai: [
    {
      id: "gpt-5.4-mini",
      name: "GPT-5.4 mini",
      provider: "openai",
      contextWindow: 272000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gpt-5-6-luna",
      name: "GPT-5.6 Luna",
      provider: "openai",
      contextWindow: 1050000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gpt-5-6-terra",
      name: "GPT-5.6 Terra",
      provider: "openai",
      contextWindow: 1050000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gpt-5-6-sol",
      name: "GPT-5.6 Sol",
      provider: "openai",
      contextWindow: 1050000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gpt-6-3-astra",
      name: "GPT-6.3 Astra",
      provider: "openai",
      contextWindow: 1050000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gpt-6-astra",
      name: "GPT-6 Astra",
      provider: "openai",
      contextWindow: 1050000,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gpt-5.5",
      name: "GPT-5.5",
      provider: "openai",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: true,
    },
  ],
  "openai-codex": [
    {
      id: "gpt-5.3-codex",
      name: "GPT-5.3 Codex",
      provider: "openai-codex",
      contextWindow: 128000,
      supportsThinking: true,
      supportsVision: true,
    },
  ],
  google: [
    {
      id: "gemini-3.1-flash-lite",
      name: "Gemini 3.1 Flash-Lite",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-3.5-flash-lite",
      name: "Gemini 3.5 Flash-Lite",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-3.6-flash",
      name: "Gemini 3.6 Flash",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-3.8-flash",
      name: "Gemini 3.8 Flash",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-4-carbon",
      name: "Gemini 4 Carbon",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-4-argon",
      name: "Gemini 4 Argon",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-3.7-flash",
      name: "Gemini 3.7 Flash",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-3.5-flash",
      name: "Gemini 3.5 Flash",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemini-3.1-pro-preview",
      name: "Gemini 3.1 Pro",
      provider: "google",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
  ],
  zai: [
    {
      id: "glm-5.4",
      name: "GLM-5.4",
      provider: "zai",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "glm-5.2",
      name: "GLM-5.2",
      provider: "zai",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: false,
    },
    {
      id: "glm-5.2-max",
      name: "GLM-5.2 (Max Reasoning)",
      provider: "zai",
      contextWindow: 1000000,
      supportsThinking: true,
      supportsVision: false,
    },
  ],
  cursor: [
    {
      id: "composer-2.5",
      name: "Composer 2.5",
      provider: "cursor",
      contextWindow: 200000,
      supportsThinking: true,
      supportsVision: false,
    },
  ],
  groq: [
    {
      id: "qwen/qwen3-32b",
      name: "Qwen3 32B",
      provider: "groq",
      contextWindow: 131072,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "openai/gpt-oss-120b",
      name: "GPT-OSS 120B",
      provider: "groq",
      contextWindow: 131072,
      supportsThinking: true,
      supportsVision: false,
    },
  ],
  openrouter: [
    {
      id: "meta/muse-glimmer-1.5",
      name: "Muse Glimmer 1.5",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "thinkingmachines/inkling-2-mini",
      name: "Inkling 2 Mini",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "thinkingmachines/inkling-2-small",
      name: "Inkling 2 Small",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "thinkingmachines/inkling",
      name: "Inkling",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "deepseek/deepseek-v4-pro",
      name: "DeepSeek V4 Pro",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: false,
    },
    {
      id: "deepseek/deepseek-v4.1-flash-1017",
      name: "DeepSeek V4.1 Flash",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "minimax/minimax-m3",
      name: "MiniMax M3",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "mistralai/mistral-large-4-0",
      name: "Mistral Large 4",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "nvidia/nemotron-3.5-lightning",
      name: "Nemotron 3.5 Lightning",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: false,
    },
    {
      id: "qwen/qwen4-35b-a3b",
      name: "Qwen4 35B",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "minimax/minimax-m3.1-flash",
      name: "MiniMax M3.1 Flash",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "mistralai/mistral-5-flash",
      name: "Mistral 5 Flash",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "mistralai/mistral-5-nano",
      name: "Mistral 5 Nano",
      provider: "openrouter",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
  ],
  moonshot: [
    {
      id: "kimi-k3",
      name: "Kimi K3",
      provider: "moonshot",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
  ],
  ollama: [
    {
      id: "qwen3.5:0.8b",
      name: "Qwen 3.5 0.8B",
      provider: "ollama",
      contextWindow: 256000,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "qwen3.5:2b",
      name: "Qwen 3.5 2B",
      provider: "ollama",
      contextWindow: 256000,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "qwen3.5:4b",
      name: "Qwen 3.5 4B",
      provider: "ollama",
      contextWindow: 256000,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "qwen3.5:latest",
      name: "Qwen 3.5 9B",
      provider: "ollama",
      contextWindow: 256000,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "qwen3.5:27b",
      name: "Qwen 3.5 27B",
      provider: "ollama",
      contextWindow: 256000,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "flint:latest",
      name: "Flint (Recursive)",
      provider: "ollama",
      contextWindow: 262144,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "flint:40b",
      name: "Flint 40B (Recursive)",
      provider: "ollama",
      contextWindow: 262144,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "muse-glimmer-1.5:latest",
      name: "Muse Glimmer 1.5",
      provider: "ollama",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "inkling-2-mini:latest",
      name: "Inkling 2 Mini (Looped)",
      provider: "ollama",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "inkling-2-mini:26b-a5b",
      name: "Inkling 2 Mini 26B",
      provider: "ollama",
      contextWindow: 1048576,
      supportsThinking: true,
      supportsVision: true,
    },
    {
      id: "gemma4:12b",
      name: "Gemma 4 12B",
      provider: "ollama",
      contextWindow: 256000,
      supportsThinking: false,
      supportsVision: true,
    },
    {
      id: "gemma3:270m",
      name: "Gemma 3 270M",
      provider: "ollama",
      contextWindow: 32768,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "gemma3:1b",
      name: "Gemma 3 1B",
      provider: "ollama",
      contextWindow: 32768,
      supportsThinking: false,
      supportsVision: false,
    },
    {
      id: "gemma3:4b",
      name: "Gemma 3 4B",
      provider: "ollama",
      contextWindow: 131072,
      supportsThinking: false,
      supportsVision: true,
    },
    {
      id: "gemma3:latest",
      name: "Gemma 3 (default)",
      provider: "ollama",
      contextWindow: 131072,
      supportsThinking: false,
      supportsVision: true,
    },
    {
      id: "gemma3:12b",
      name: "Gemma 3 12B",
      provider: "ollama",
      contextWindow: 131072,
      supportsThinking: false,
      supportsVision: true,
    },
    {
      id: "gemma3:27b",
      name: "Gemma 3 27B",
      provider: "ollama",
      contextWindow: 131072,
      supportsThinking: false,
      supportsVision: true,
    },
  ],
};

export class ModelFallback {
  private config: FallbackConfig;

  constructor(config?: Partial<FallbackConfig>) {
    this.config = { ...DEFAULT_FALLBACK_CONFIG, ...config };
  }

  /**
   * Get available models for a provider
   */
  getModelsForProvider(provider: Provider): ModelInfo[] {
    return AVAILABLE_MODELS[provider] || [];
  }

  /**
   * Get all available models
   */
  getAllModels(): ModelInfo[] {
    return Object.values(AVAILABLE_MODELS).flat();
  }

  /**
   * Get model info by ID
   */
  getModelInfo(modelId: string): ModelInfo | undefined {
    return this.getAllModels().find((m) => m.id === modelId);
  }

  /**
   * Check if an error is retryable
   */
  isRetryableError(error: Error): boolean {
    const errorMessage = error.message.toLowerCase();
    return this.config.retryableErrors.some((retryable) =>
      errorMessage.includes(retryable),
    );
  }

  /**
   * Get fallback model for a given model
   */
  getFallbackModel(currentModel: string, provider: Provider): string | null {
    const models = this.getModelsForProvider(provider);
    const currentIndex = models.findIndex((m) => m.id === currentModel);

    if (currentIndex === -1 || currentIndex === models.length - 1) {
      return null;
    }

    return models[currentIndex + 1].id;
  }

  /**
   * Check if should retry based on attempt count
   */
  shouldRetry(attemptCount: number): boolean {
    return attemptCount < this.config.maxRetries;
  }
}
