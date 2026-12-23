/**
 * RAM-aware Ollama model selection (Qwen, Gemma, etc.)
 * Shared by renderer (via IPC hint), gateway (Node os.totalmem), and docs/tests.
 *
 * Requirement values are minimum **total** system RAM (GB) per model tier, matching UI copy.
 */

export const QWEN_RAM_REQUIREMENTS: Record<string, number> = {
  "qwen3.5:0.8b": 4,
  "qwen3.5:2b": 8,
  "qwen3.5:4b": 12,
  "qwen3.5:4b-q4_k_m": 10, // Q4 optimized - lighter than full 4B
  "qwen3.5:latest": 16,
  "qwen3.5:9b-q4_k_m": 12, // Q4 optimized - 25% lighter than full 9B
  "qwen3.5:27b": 32,
};

/** Recursive Flint — ~23GB quantized on Ollama; MoE with ~2.5B active params/token */
export const FLINT_RAM_REQUIREMENTS: Record<string, number> = {
  "flint:latest": 24,
  "flint:40b": 24,
  flint: 24,
};

export const FLINT_MODEL_SIZES: Record<string, number> = {
  "flint:latest": 23,
  "flint:40b": 23,
  flint: 23,
};

const FLINT_PREFERENCE_ORDER: readonly string[] = ["flint:latest", "flint:40b", "flint"];

/**
 * Thinking Machines Inkling 2 Mini — 26B MoE (~5B active), natively 4-bit, ~20GB on Ollama.
 * Middle layers are looped at inference (more compute per token, not more RAM). Needs 32GB+.
 */
export const INKLING_RAM_REQUIREMENTS: Record<string, number> = {
  "muse-glimmer-1.5:latest": 32,
  "muse-glimmer-1.5": 32,
  "inkling-2-mini:latest": 32,
  "inkling-2-mini:26b-a5b": 32,
  "inkling-2-mini": 32,
};

export const INKLING_MODEL_SIZES: Record<string, number> = {
  "inkling-2-mini:latest": 20,
  "inkling-2-mini:26b-a5b": 20,
  "inkling-2-mini": 20,
};

const INKLING_PREFERENCE_ORDER: readonly string[] = [
  "inkling-2-mini:latest",
  "inkling-2-mini:26b-a5b",
  "inkling-2-mini",
];

export const QWEN_MODEL_SIZES: Record<string, number> = {
  "qwen3.5:0.8b": 1.0,
  "qwen3.5:2b": 2.7,
  "qwen3.5:4b": 3.4,
  "qwen3.5:4b-q4_k_m": 2.8, // Q4 optimized - ~18% smaller
  "qwen3.5:latest": 6.6,
  "qwen3.5:9b-q4_k_m": 5.0, // Q4 optimized - ~24% smaller
  "qwen3.5:27b": 17,
};

export const GEMMA4_RAM_REQUIREMENTS: Record<string, number> = {
  "gemma4:e2b": 6,
  "gemma4:e4b": 10,
  "gemma4:12b": 16,
  "gemma4:26b": 24,
};

export const GEMMA4_MODEL_SIZES: Record<string, number> = {
  "gemma4:e2b": 4.5,
  "gemma4:e4b": 7.2,
  "gemma4:12b": 7.6,
  "gemma4:26b": 16,
};

export const GEMMA_RAM_REQUIREMENTS: Record<string, number> = {
  "gemma3:270m": 2,
  "gemma3:1b": 4,
  "gemma3:4b": 10,
  "gemma3:4b-it-q4_k_m": 8, // Q4 optimized - verified from web search
  "gemma3:4b-it-qat": 9, // Quantization-aware trained - better quality
  "gemma3:latest": 10,
  "gemma3:12b": 16,
  "gemma3:12b-it-q4_k_m": 14, // Q4 optimized - ~12% lighter
  "gemma3:27b": 32,
};

export const GEMMA_MODEL_SIZES: Record<string, number> = {
  "gemma3:270m": 0.3,
  "gemma3:1b": 0.85,
  "gemma3:4b": 3.3,
  "gemma3:4b-it-q4_k_m": 3.3, // Verified from web search
  "gemma3:4b-it-qat": 4.0, // QAT variant - slightly larger
  "gemma3:latest": 3.3,
  "gemma3:12b": 8.1,
  "gemma3:12b-it-q4_k_m": 8.1, // Verified from web search
  "gemma3:27b": 17,
};

/** Prefer larger (more capable) models first; Q4 variants preferred for speed; first that fits RAM wins */
const QWEN_PREFERENCE_ORDER: readonly string[] = [
  "qwen3.5:27b",
  "qwen3.5:9b-q4_k_m", // Q4 optimized - prefer over full 9B
  "qwen3.5:latest",
  "qwen3.5:4b-q4_k_m", // Q4 optimized - prefer over full 4B
  "qwen3.5:4b",
  "qwen3.5:2b",
  "qwen3.5:0.8b",
];

const GEMMA4_PREFERENCE_ORDER: readonly string[] = [
  "gemma4:26b",
  "gemma4:12b",
  "gemma4:e4b",
  "gemma4:e2b",
];

const GEMMA3_PREFERENCE_ORDER: readonly string[] = [
  "gemma3:27b",
  "gemma3:12b-it-q4_k_m", // Q4 optimized - prefer over full 12B
  "gemma3:12b",
  "gemma3:4b-it-qat", // QAT - better quality than Q4
  "gemma3:4b-it-q4_k_m", // Q4 optimized - prefer over full 4B
  "gemma3:latest",
  "gemma3:4b",
  "gemma3:1b",
  "gemma3:270m",
];

export function bytesToRamGbRounded(totalBytes: number): number {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return 0;
  return Math.round((totalBytes / 1024 ** 3) * 10) / 10;
}

export function pickFittingOllamaModelId(
  requirements: Record<string, number>,
  preferenceOrder: readonly string[],
  totalRamGb: number,
): string {
  for (const id of preferenceOrder) {
    const need = requirements[id];
    if (need !== undefined && need <= totalRamGb) return id;
  }
  for (let i = preferenceOrder.length - 1; i >= 0; i--) {
    const id = preferenceOrder[i];
    const need = requirements[id];
    if (need !== undefined) return id;
  }
  return preferenceOrder[0] ?? "qwen3.5:0.8b";
}

export function getRecommendedQwenModel(totalRamGb?: number): string {
  if (totalRamGb === undefined || !Number.isFinite(totalRamGb) || totalRamGb <= 0) {
    return "qwen3.5:latest";
  }
  return pickFittingOllamaModelId(QWEN_RAM_REQUIREMENTS, QWEN_PREFERENCE_ORDER, totalRamGb);
}

export function getRecommendedGemmaModel(totalRamGb?: number): string {
  if (totalRamGb === undefined || !Number.isFinite(totalRamGb) || totalRamGb <= 0) {
    return "gemma4:12b";
  }
  return pickFittingOllamaModelId(
    { ...GEMMA4_RAM_REQUIREMENTS, ...GEMMA_RAM_REQUIREMENTS },
    [...GEMMA4_PREFERENCE_ORDER, ...GEMMA3_PREFERENCE_ORDER],
    totalRamGb,
  );
}

export function getRecommendedFlintModel(totalRamGb?: number): string {
  if (totalRamGb === undefined || !Number.isFinite(totalRamGb) || totalRamGb <= 0) {
    return "flint:latest";
  }
  return pickFittingOllamaModelId(FLINT_RAM_REQUIREMENTS, FLINT_PREFERENCE_ORDER, totalRamGb);
}

export function getRecommendedInklingModel(totalRamGb?: number): string {
  if (totalRamGb === undefined || !Number.isFinite(totalRamGb) || totalRamGb <= 0) {
    return "inkling-2-mini:latest";
  }
  return pickFittingOllamaModelId(INKLING_RAM_REQUIREMENTS, INKLING_PREFERENCE_ORDER, totalRamGb);
}

export function getOllamaRamRequirementGb(modelId: string): number | undefined {
  const baseId = modelId.split("/").pop() ?? modelId;
  return (
    FLINT_RAM_REQUIREMENTS[baseId] ??
    INKLING_RAM_REQUIREMENTS[baseId] ??
    QWEN_RAM_REQUIREMENTS[baseId] ??
    GEMMA4_RAM_REQUIREMENTS[baseId] ??
    GEMMA_RAM_REQUIREMENTS[baseId]
  );
}

/** Local Ollama model families Paprwork ships in the picker (id prefix before ":"). */
const OLLAMA_MODEL_FAMILIES = new Set(["qwen3.5", "flint", "inkling-2-mini", "gemma4", "gemma3"]);

/**
 * True when a model id is one of our local Ollama models (e.g. "inkling-2-mini:latest").
 * Lets jobs that set only `model` still route to Ollama and stay desktop-only.
 */
export function isKnownOllamaModelId(modelId: string | undefined | null): boolean {
  if (!modelId) return false;
  const baseId = modelId.split("/").pop() ?? modelId;
  if (getOllamaRamRequirementGb(baseId) !== undefined) return true;
  return OLLAMA_MODEL_FAMILIES.has(baseId.split(":")[0]);
}

/** Provider for a job: explicit provider wins; otherwise infer "ollama" from a local model id. */
export function inferJobProvider(provider: string | undefined, model: string | undefined): string | undefined {
  if (provider) return provider;
  return isKnownOllamaModelId(model) ? "ollama" : undefined;
}

export function ollamaModelFitsHostRam(modelId: string, totalRamGb: number): boolean {
  const need = getOllamaRamRequirementGb(modelId);
  if (need === undefined) return true;
  return need <= totalRamGb;
}
