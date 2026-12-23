/**
 * AI Models Configuration
 * Matching Paprwork v1 model list exactly
 */

import type { Provider, ModelReasoning } from "../../src/core/types/agents";

export interface AIModel {
  id: string;
  name: string;
  description: string;
  provider: Provider;
  group: string;
  supportsThinking?: boolean;
  defaultThinkingBudget?: number;
  extendedThinking?: boolean;
  reasoning?: ModelReasoning;
  maxTokens?: number; // Output token limit
  requiresApiKey: string;
}

export const CHAT_MODELS: AIModel[] = [
  // Auto — Jev picks the model + effort per turn from the ladder for whichever
  // provider the chat is authenticated with (see agent/jevTurnRouter.ts).
  // Two axes: capability (Haiku / Sonnet / Opus) and effort (low / medium /
  // high), chosen independently per message.
  {
    id: "auto",
    name: "Auto",
    provider: "anthropic",
    description: "Picks the best model and effort for each message",
    group: "Anthropic",
    supportsThinking: false,
    defaultThinkingBudget: 0,
    maxTokens: 128000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  // Anthropic — weakest to strongest (Haiku → Sonnet → Opus → Fable 5.1)
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    provider: "anthropic",
    description: "Fastest model, great for simple tasks",
    group: "Anthropic",
    supportsThinking: false,
    defaultThinkingBudget: 0,
    maxTokens: 8192,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    provider: "anthropic",
    description: "Previous Sonnet — balanced speed and intelligence",
    group: "Anthropic",
    supportsThinking: true,
    defaultThinkingBudget: 10000,
    maxTokens: 16000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    provider: "anthropic",
    description:
      "Latest Sonnet — agentic coding, tool use, browser/terminal work (recommended)",
    group: "Anthropic",
    supportsThinking: true,
    defaultThinkingBudget: 0,
    maxTokens: 128000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-sonnet-5",
    name: "Claude Sonnet 5",
    provider: "anthropic",
    description: "Previous Sonnet generation — still available for pinned chats",
    group: "Anthropic",
    supportsThinking: true,
    defaultThinkingBudget: 0,
    maxTokens: 128000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    provider: "anthropic",
    description: "Most capable model for complex tasks",
    group: "Anthropic",
    supportsThinking: true,
    defaultThinkingBudget: 32000,
    maxTokens: 16000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-opus-4-7",
    name: "Claude Opus 4.7",
    provider: "anthropic",
    description: "Latest frontier model with enhanced reasoning",
    group: "Anthropic",
    supportsThinking: true,
    defaultThinkingBudget: 32000,
    maxTokens: 16000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-opus-4-7-high",
    name: "Claude Opus 4.7 (High Reasoning)",
    provider: "anthropic",
    description: "Opus 4.7 with extended thinking for deep analysis",
    group: "Anthropic",
    supportsThinking: true,
    extendedThinking: true,
    defaultThinkingBudget: 64000,
    maxTokens: 16000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-opus-5",
    name: "Claude Opus 5",
    provider: "anthropic",
    description: "Previous Opus generation — still available for pinned chats",
    group: "Anthropic",
    supportsThinking: true,
    defaultThinkingBudget: 0,
    maxTokens: 128000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    provider: "anthropic",
    description:
      "Latest Opus frontier — adaptive thinking (always on), 1M context, agentic coding",
    group: "Anthropic",
    supportsThinking: true,
    // Adaptive, and on this model it cannot be switched off — see
    // `anthropicModelRequiresAlwaysOnThinking`. The 0 is the same "let the
    // model decide" value Opus 5 and Fable 5.1 carry, not a request for none.
    defaultThinkingBudget: 0,
    maxTokens: 128000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    provider: "anthropic",
    description:
      "Previous Fable generation — consider Claude Fable 5.2 for latest long-horizon work",
    group: "Anthropic",
    supportsThinking: true,
    defaultThinkingBudget: 0,
    maxTokens: 128000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    provider: "anthropic",
    description:
      "Latest Fable — adaptive thinking (always on), 1M context, demanding reasoning and long-horizon agentic work",
    group: "Anthropic",
    supportsThinking: true,
    defaultThinkingBudget: 0,
    maxTokens: 128000,
    requiresApiKey: "ANTHROPIC_API_KEY",
  },

  // Z.ai GLM — via Papr proxy (OpenAI-compatible API)
  {
    id: "glm-5.4",
    name: "GLM-5.4",
    provider: "zai",
    description:
      "Z.ai frontier coding model — 1M context, strong agentic and long-horizon tasks",
    group: "Z.ai (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "high" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "glm-5.2",
    name: "GLM-5.2",
    provider: "zai",
    description:
      "Z.ai frontier coding model — 1M context, strong agentic and long-horizon tasks",
    group: "Z.ai (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "high" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "glm-5.2-max",
    name: "GLM-5.2 (Max Reasoning)",
    provider: "zai",
    description:
      "GLM-5.2 with maximum reasoning effort for complex multi-step coding",
    group: "Z.ai (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "max" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },

  // Moonshot Kimi — via Papr proxy (OpenAI-compatible API)
  {
    id: "kimi-k3",
    name: "Kimi K3",
    provider: "moonshot",
    description:
      "Moonshot's 2.8T flagship — 1M context, native vision, deep reasoning",
    group: "Moonshot (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "max" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },

  // OpenRouter — via Papr proxy (opt-in under Settings → AI Models → Models in chat)
  {
    id: "meta/muse-glimmer-1.5",
    name: "Muse Glimmer 1.5",
    provider: "openrouter",
    description: "Meta open model for coding and agents — 1M context, vision, low cost",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    maxTokens: 65536,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "thinkingmachines/inkling-2-mini",
    name: "Inkling 2 Mini",
    provider: "openrouter",
    description: "Thinking Machines looped model — 1M context, very low cost, thinking",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 65536,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "thinkingmachines/inkling-2-small",
    name: "Inkling 2 Small",
    provider: "openrouter",
    description: "Larger Inkling 2 — 1M context, stronger reasoning, still low cost",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "thinkingmachines/inkling",
    name: "Inkling",
    provider: "openrouter",
    description: "Thinking Machines flagship — 1M context, text, image and audio input",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "deepseek/deepseek-v4-pro",
    name: "DeepSeek V4 Pro",
    provider: "openrouter",
    description: "DeepSeek's strongest reasoning model — 1M context",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "deepseek/deepseek-v4.1-flash-1017",
    name: "DeepSeek V4.1 Flash",
    provider: "openrouter",
    description: "Very cheap and fast — 1M context, good for background jobs",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "minimax/minimax-m3",
    name: "MiniMax M3",
    provider: "openrouter",
    description: "Long-horizon agent model — 1M context, vision",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "mistralai/mistral-large-4-0",
    name: "Mistral Large 4",
    provider: "openrouter",
    description: "Mistral flagship (EU) — 1M context, vision",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "nvidia/nemotron-3.5-lightning",
    name: "Nemotron 3.5 Lightning",
    provider: "openrouter",
    description: "NVIDIA's fast reasoning model — 1M context, very low cost",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "qwen/qwen4-35b-a3b",
    name: "Qwen4 35B",
    provider: "openrouter",
    description: "Newest fast Qwen — 1M context, vision",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 65536,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "minimax/minimax-m3.1-flash",
    name: "MiniMax M3.1 Flash",
    provider: "openrouter",
    description: "Fast, cheap MiniMax — 1M context, vision",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "mistralai/mistral-5-flash",
    name: "Mistral 5 Flash",
    provider: "openrouter",
    description: "Newest fast Mistral — 1M context, vision",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "mistralai/mistral-5-nano",
    name: "Mistral 5 Nano",
    provider: "openrouter",
    description: "Smallest, cheapest Mistral — 1M context, vision",
    group: "OpenRouter (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },

  // Groq — via Papr proxy (fast LPU inference, auto prompt caching on GPT-OSS)
  {
    id: "qwen/qwen3-32b",
    name: "Qwen3 32B",
    provider: "groq",
    description:
      "Qwen3 32B on Groq — 131k context, fast inference (~662 TPS)",
    group: "Groq (via Papr)",
    supportsThinking: false,
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },
  {
    id: "openai/gpt-oss-120b",
    name: "GPT-OSS 120B",
    provider: "groq",
    description:
      "OpenAI GPT-OSS 120B on Groq — 128k context, reasoning, automatic prompt caching",
    group: "Groq (via Papr)",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 131072,
    requiresApiKey: "PAPR_API_KEY",
  },

  // OpenAI — weakest to strongest
  {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 mini",
    provider: "openai",
    description: "Strong mini model for coding, computer use, and subagents",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5-6-luna",
    name: "GPT-5.6 Luna",
    provider: "openai",
    description:
      "Fastest GPT-5.6 tier — high-volume tasks, drafts, and classification",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5-6-terra",
    name: "GPT-5.6 Terra",
    provider: "openai",
    description:
      "Balanced GPT-5.6 tier — everyday coding, analysis, and knowledge work",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5-6-sol-low",
    name: "GPT-5.6 Sol (Low Reasoning)",
    provider: "openai",
    description: "GPT-5.6 flagship with faster, lighter reasoning",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "low" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5-6-sol",
    name: "GPT-5.6 Sol",
    provider: "openai",
    description:
      "Latest frontier flagship — coding, agentic work, computer use (recommended)",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5-6-sol-high",
    name: "GPT-5.6 Sol (High Reasoning)",
    provider: "openai",
    description: "GPT-5.6 flagship with deeper reasoning for complex tasks",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "high" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-6-3-astra",
    name: "GPT-6.3 Astra",
    provider: "openai",
    description:
      "Newest OpenAI flagship — hardest coding, visual design and research; effort up to max",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-6-astra",
    name: "GPT-6 Astra",
    provider: "openai",
    description:
      "Most capable OpenAI model — end-to-end reasoning, coding, computer use, research",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5.5-low",
    name: "GPT-5.5 (Low Reasoning)",
    provider: "openai",
    description: "Previous-gen frontier model with lighter reasoning",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "low" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5.5",
    name: "GPT-5.5",
    provider: "openai",
    description: "Previous-gen frontier flagship with balanced reasoning",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5.5-high",
    name: "GPT-5.5 (High Reasoning)",
    provider: "openai",
    description: "Previous-gen frontier model with deeper reasoning",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "high" },
    maxTokens: 128000,
    requiresApiKey: "OPENAI_API_KEY",
  },
  {
    id: "gpt-5.3-codex",
    name: "GPT-5.3 Codex",
    provider: "openai-codex",
    description: "Codex model — requires OpenAI API key (not available via ChatGPT OAuth)",
    group: "OpenAI",
    supportsThinking: true,
    reasoning: { effort: "medium" },
    maxTokens: 16384,
    requiresApiKey: "OPENAI_API_KEY",
  },

  // Google — weakest to strongest (see ai.google.dev/gemini-api/docs/models)
  {
    id: "gemini-2.5-flash-lite",
    name: "Gemini 2.5 Flash Lite",
    description:
      "Legacy budget tier — consider Gemini 3.1 Flash-Lite for new projects",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 5000,
    maxTokens: 8192,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-3.1-flash-lite",
    name: "Gemini 3.1 Flash-Lite",
    description:
      "Cost-efficient Gemini 3 — consider Gemini 3.5 Flash-Lite for new projects",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 3000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash-Lite",
    description:
      "Fastest, lowest-cost 3.5 tier — high-volume automation and subagents",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 2000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-2.5-flash",
    name: "Gemini 2.5 Flash",
    description:
      "Legacy price-performance flash — consider Gemini 3.5 Flash for agentic work",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 8000,
    maxTokens: 8192,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-3.5-flash",
    name: "Gemini 3.5 Flash",
    description:
      "Previous-gen flagship flash — consider Gemini 3.6 Flash for agentic work",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 10000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-3-flash-preview",
    name: "Gemini 3 Flash (Preview)",
    description:
      "Preview flash — fast frontier intelligence at lower cost than 3.5 Flash",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 8000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-3.6-flash",
    name: "Gemini 3.6 Flash",
    description:
      "Previous-gen flash — consider Gemini 3.8 Flash for latest agentic coding",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 10000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-3.7-flash",
    name: "Gemini 3.7 Flash",
    description:
      "Previous-gen flash — consider Gemini 3.8 Flash for best reasoning and coding",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 10000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    description:
      "Latest GA flash — best reasoning, software engineering, and agentic work (recommended)",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 10000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    description:
      "Strongest Gemini — hardest software engineering, math and science, long autonomous agents",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 16000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    description:
      "Frontier Gemini with fast end-to-end task completion across coding and knowledge work",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 16000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-4-argon",
    name: "Gemini 4 Argon",
    description:
      "Efficient Gemini 4 reasoning — faster and cheaper per turn than Carbon",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 16000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    description:
      "Fast, efficient Gemini 4 for everyday coding and agent work",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 16000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },
  {
    id: "gemini-3.1-pro-preview",
    name: "Gemini 3.1 Pro",
    description:
      "Most capable Gemini — complex reasoning, deep research, multimodal analysis",
    provider: "google",
    group: "Google",
    supportsThinking: true,
    defaultThinkingBudget: 16000,
    maxTokens: 65536,
    requiresApiKey: "GOOGLE_GENERATIVE_AI_API_KEY",
  },

  // Ollama (On-Device) — smallest to largest
  {
    id: "qwen3.5:0.8b",
    name: "Qwen 3.5 0.8B",
    provider: "ollama",
    description: "Fastest • 4GB+ RAM • Ultra-low resource usage",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "qwen3.5:2b",
    name: "Qwen 3.5 2B",
    provider: "ollama",
    description: "Balanced • 8GB+ RAM • Great for laptops",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "qwen3.5:4b-q4_k_m",
    name: "Qwen 3.5 4B",
    provider: "ollama",
    description: "Good quality • 10GB+ RAM • Q4 optimized (faster)",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "qwen3.5:latest",
    name: "Qwen 3.5 9B (full)",
    provider: "ollama",
    description: "Best quality • 16GB+ RAM • Recommended",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "qwen3.5:9b-q4_k_m",
    name: "Qwen 3.5 9B",
    provider: "ollama",
    description: "Best balance • 12GB+ RAM • Q4 optimized (1.5x faster)",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "qwen3.5:27b",
    name: "Qwen 3.5 27B",
    provider: "ollama",
    description: "Highest quality • 32GB+ RAM • 256K context",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },

  // Recursive Flint (On-Device) — MoE coding agent (Apache 2.0, ollama.com/library/flint)
  {
    id: "flint:latest",
    name: "Flint (Recursive)",
    provider: "ollama",
    description:
      "Coding agent • 24GB+ RAM • MoE 40B (~2.5B active) • 256K context • Apache 2.0",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 16384,
    requiresApiKey: "NONE",
  },
  {
    id: "flint:40b",
    name: "Flint 40B (Recursive)",
    provider: "ollama",
    description: "Same as flint:latest • explicit 40b tag • agentic coding & tools",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 16384,
    requiresApiKey: "NONE",
  },

  // Muse Glimmer 1.5 (On-Device) — Meta open-weight model for coding and agents (Apache 2.0, ollama.com/library/muse-glimmer-1.5)
  {
    id: "muse-glimmer-1.5:latest",
    name: "Muse Glimmer 1.5",
    provider: "ollama",
    description: "Meta • 32GB+ RAM • 30B • 1M context • vision • coding & agents • Apache 2.0",
    group: "Ollama (On-Device)",
    supportsThinking: true,
    maxTokens: 16384,
    requiresApiKey: "NONE",
  },
  // Inkling 2 Mini (On-Device) — Thinking Machines open-weight looped MoE (Apache 2.0, ollama.com/library/inkling-2-mini)
  {
    id: "inkling-2-mini:latest",
    name: "Inkling 2 Mini (Looped)",
    provider: "ollama",
    description:
      "Looped reasoning • 32GB+ RAM • MoE 26B (~5B active) • 1M context • vision • Apache 2.0",
    group: "Ollama (On-Device)",
    supportsThinking: true,
    maxTokens: 16384,
    requiresApiKey: "NONE",
  },
  {
    id: "inkling-2-mini:26b-a5b",
    name: "Inkling 2 Mini 26B",
    provider: "ollama",
    description: "Same as inkling-2-mini:latest • explicit 26b-a5b tag • native 4-bit (~20GB)",
    group: "Ollama (On-Device)",
    supportsThinking: true,
    maxTokens: 16384,
    requiresApiKey: "NONE",
  },

  // Gemma 4 (On-Device) — latest open models (see deepmind.google/models/gemma)
  {
    id: "gemma4:e2b",
    name: "Gemma 4 E2B",
    provider: "ollama",
    description: "Edge • ~6GB RAM • Mobile/IoT • 128K context",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma4:e4b",
    name: "Gemma 4 E4B",
    provider: "ollama",
    description: "Edge • ~10GB RAM • Multimodal • 128K context",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma4:12b",
    name: "Gemma 4 12B",
    provider: "ollama",
    description: "Recommended • ~16GB RAM • Unified multimodal • 256K context",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma4:26b",
    name: "Gemma 4 26B",
    provider: "ollama",
    description: "Workstation • ~24GB RAM • MoE (4B active) • 256K context",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },

  // Gemma 3 (On-Device) — legacy Q4_K_M and QAT optimized variants
  {
    id: "gemma3:270m",
    name: "Gemma 3 270M",
    provider: "ollama",
    description: "Smallest Gemma 3 • ~2GB RAM • Ultra-lightweight",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma3:1b",
    name: "Gemma 3 1B",
    provider: "ollama",
    description: "Compact • ~4GB RAM • Good for basic tasks",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma3:4b-it-q4_k_m",
    name: "Gemma 3 4B",
    provider: "ollama",
    description: "Balanced • 8GB+ RAM • Q4 optimized (faster)",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma3:4b-it-qat",
    name: "Gemma 3 4B QAT",
    provider: "ollama",
    description: "High quality • 9GB+ RAM • Quantization-aware trained",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma3:latest",
    name: "Gemma 3 (default tag)",
    provider: "ollama",
    description: "Ollama default Gemma 3 build • Recommended to try first",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma3:12b-it-q4_k_m",
    name: "Gemma 3 12B",
    provider: "ollama",
    description: "High quality • 14GB+ RAM • Q4 optimized • 128K context",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
  {
    id: "gemma3:27b",
    name: "Gemma 3 27B",
    provider: "ollama",
    description: "Largest Gemma 3 • ~32GB+ RAM • 128K context",
    group: "Ollama (On-Device)",
    supportsThinking: false,
    maxTokens: 8192,
    requiresApiKey: "NONE",
  },
];

// Group models by provider
export const getModelGroups = (): Record<string, AIModel[]> => {
  return CHAT_MODELS.reduce(
    (acc, model) => {
      if (!acc[model.group]) {
        acc[model.group] = [];
      }
      acc[model.group].push(model);
      return acc;
    },
    {} as Record<string, AIModel[]>,
  );
};

// Get model by ID
export const getModelById = (id: string): AIModel | undefined => {
  return CHAT_MODELS.find((m) => m.id === id);
};

/** Mid-tier model IDs per provider, in preference order for default selection */
export const MID_TIER_MODEL_IDS = [
  "claude-sonnet-5-5", // Anthropic mid (latest)
  "claude-sonnet-5", // Anthropic mid (previous)
  "claude-sonnet-4-6", // Anthropic mid (legacy)
  "gpt-5-6-sol", // OpenAI flagship
  "gpt-5-6-terra", // OpenAI balanced
  "gpt-5-6-luna", // OpenAI fast (ChatGPT sign-in and API key)
  "gpt-5.3-codex", // OpenAI Codex (API key only)
  "gemini-3.8-flash", // Google mid
];

/** Default model IDs when no saved preference - first available wins */
export const DEFAULT_MODEL_IDS = [
  "claude-sonnet-5-5", // Anthropic
  "claude-sonnet-5", // Anthropic legacy
  "claude-sonnet-4-6", // Anthropic legacy
  "gpt-5-6-sol", // OpenAI latest
  "gemini-3.8-flash", // Google
];

export {
  QWEN_RAM_REQUIREMENTS,
  QWEN_MODEL_SIZES,
  GEMMA_RAM_REQUIREMENTS,
  GEMMA_MODEL_SIZES,
  GEMMA4_RAM_REQUIREMENTS,
  GEMMA4_MODEL_SIZES,
  bytesToRamGbRounded,
  pickFittingOllamaModelId,
  getRecommendedQwenModel,
  getRecommendedGemmaModel,
  getOllamaRamRequirementGb,
  ollamaModelFitsHostRam,
} from "../../src/core/utils/ollamaModelFit";
