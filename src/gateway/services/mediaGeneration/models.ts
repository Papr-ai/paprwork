import { isOpenAICodexModel } from "../../utils/modelNormalizer.js";
import type { MediaAuthContext } from "./mediaAuth.js";
import { describeOpenAiMediaAuth } from "./mediaAuth.js";
import type {
  ListMediaModelsResult,
  MediaConstraints,
  MediaModelDefinition,
  ResolvedMediaModel,
} from "./types.js";

export const MEDIA_MODELS: readonly MediaModelDefinition[] = [
  {
    id: "gemini-3.1-flash-image",
    label: "Gemini 3.1 Flash Image",
    kind: "image",
    provider: "google",
    apiStyle: "gemini_generate_content",
    remoteModel: "gemini-3.1-flash-image",
    implemented: true,
    defaultAspectRatio: "1:1",
    supportedAspectRatios: ["1:1", "3:4", "4:3", "9:16", "16:9"],
  },
  {
    id: "gemini-3-pro-image",
    label: "Gemini 3 Pro Image",
    kind: "image",
    provider: "google",
    apiStyle: "gemini_generate_content",
    remoteModel: "gemini-3-pro-image",
    implemented: true,
    defaultAspectRatio: "1:1",
    supportedAspectRatios: ["1:1", "3:4", "4:3", "9:16", "16:9"],
  },
  {
    id: "gpt-image-2",
    label: "GPT Image 2",
    kind: "image",
    provider: "openai",
    apiStyle: "openai_images",
    remoteModel: "gpt-image-2",
    codexImageModel: "gpt-image-2",
    implemented: true,
    defaultAspectRatio: "1:1",
    supportedAspectRatios: ["1:1", "3:2", "2:3", "16:9", "9:16"],
  },
  {
    id: "gpt-image-2.5-flare",
    label: "GPT Image 2.5 Flare",
    kind: "image",
    provider: "openai",
    apiStyle: "openai_images",
    remoteModel: "gpt-image-2.5-flare",
    codexImageModel: "gpt-image-2.5-flare",
    implemented: true,
    defaultAspectRatio: "1:1",
    supportedAspectRatios: ["1:1", "3:2", "2:3", "16:9", "9:16"],
  },
  {
    id: "gpt-image-2.5-sunburst",
    label: "GPT Image 2.5 Sunburst",
    kind: "image",
    provider: "openai",
    apiStyle: "openai_images",
    remoteModel: "gpt-image-2.5-sunburst",
    codexImageModel: "gpt-image-2.5-sunburst",
    implemented: true,
    defaultAspectRatio: "1:1",
    supportedAspectRatios: ["1:1", "3:2", "2:3", "16:9", "9:16"],
  },
  {
    id: "gemini-omni-1.1-flash",
    label: "Gemini Omni Flash (video)",
    kind: "video",
    provider: "google",
    apiStyle: "gemini_omni_interactions",
    remoteModel: "gemini-omni-1.1-flash",
    implemented: true,
    defaultAspectRatio: "16:9",
    supportedAspectRatios: ["16:9", "9:16"],
    defaultDurationSeconds: 10,
  },
] as const;

/** Retired Veo ids (shut down 2026-10-22) keep working: they run on Gemini Omni Flash. */
const RETIRED_MODEL_ALIASES: Record<string, string> = {
  "veo-3.1-generate-preview": "gemini-omni-1.1-flash",
  "veo-3.1-fast-generate-preview": "gemini-omni-1.1-flash",
  "veo-3.1-lite-generate-preview": "gemini-omni-1.1-flash",
};

export function getMediaModelById(modelId: string): MediaModelDefinition | undefined {
  const id = RETIRED_MODEL_ALIASES[modelId] ?? modelId;
  return MEDIA_MODELS.find((model) => model.id === id);
}

function resolveGoogleModel(
  model: MediaModelDefinition,
  ctx: MediaAuthContext,
): ResolvedMediaModel | undefined {
  if (!ctx.googleApiKey) return undefined;
  return {
    ...model,
    authKind: "google_api_key",
    apiKey: ctx.googleApiKey,
  };
}

function resolveOpenAiModel(
  model: MediaModelDefinition,
  ctx: MediaAuthContext,
): ResolvedMediaModel | undefined {
  if (ctx.openaiOAuth) {
    return {
      ...model,
      apiStyle: "openai_codex_image",
      authKind: "openai_oauth",
      oauthToken: ctx.openaiOAuth.token,
      oauthAccountId: ctx.openaiOAuth.accountId,
    };
  }
  if (ctx.openaiPlatformKey) {
    return {
      ...model,
      apiStyle: "openai_images",
      authKind: "openai_platform",
      apiKey: ctx.openaiPlatformKey,
    };
  }
  return undefined;
}

export function matchesMediaConstraints(
  model: MediaModelDefinition,
  { provider, kind }: MediaConstraints,
): boolean {
  return (
    (provider === undefined || provider === model.provider) &&
    (kind === undefined || kind === model.kind)
  );
}

/** Resolve aliases and check the requested output before accessing credentials. */
export function selectMediaModel(
  modelId: string,
  constraints: MediaConstraints = {},
): { model: MediaModelDefinition } | { error: string } {
  const model = getMediaModelById(modelId);
  if (!model) {
    if (isOpenAICodexModel(modelId)) {
      return {
        error: `"${modelId}" is a chat model, not a media generator. It can write code to edit existing footage, but cannot produce new footage through generate_media. Ask before switching models.`,
      };
    }
    return {
      error: `Unknown model "${modelId}". Call list_media_models to see supported models.`,
    };
  }
  if (!matchesMediaConstraints(model, constraints)) {
    const requested = [constraints.provider, constraints.kind]
      .filter(Boolean)
      .join(" ");
    return {
      error: `"${model.id}" (${model.provider} ${model.kind}) does not match the requested ${requested}. No generation started. Do not switch providers or output types without approval.`,
    };
  }
  if (!model.implemented) {
    return {
      error:
        model.unavailableReason ??
        `Model "${model.id}" is not available in generate_media yet.`,
    };
  }
  return { model };
}

export function resolveMediaModel(
  modelId: string,
  ctx: MediaAuthContext,
): { model?: ResolvedMediaModel; error?: string } {
  const selected = selectMediaModel(modelId);
  if ("error" in selected) return selected;
  return resolveMediaAuth(selected.model, ctx);
}

export function resolveMediaAuth(
  model: MediaModelDefinition,
  ctx: MediaAuthContext,
): { model?: ResolvedMediaModel; error?: string } {
  const resolved =
    model.provider === "google"
      ? resolveGoogleModel(model, ctx)
      : model.provider === "openai"
        ? resolveOpenAiModel(model, ctx)
        : undefined;

  if (!resolved) {
    if (model.provider === "google") {
      return {
        error: `No Google API key for ${model.label}. Add GOOGLE_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY in Settings.`,
      };
    }
    return {
      error: `No OpenAI auth for ${model.label}. ${describeOpenAiMediaAuth(ctx)}.`,
    };
  }

  return { model: resolved };
}

function authPathLabel(model: ResolvedMediaModel): string {
  switch (model.authKind) {
    case "google_api_key":
      return "Google API key";
    case "openai_platform":
      return "OpenAI Platform API key";
    case "openai_oauth":
      return "ChatGPT OAuth (Codex)";
    default: {
      const _exhaustive: never = model.authKind;
      return String(_exhaustive);
    }
  }
}

export function listMediaModels(
  ctx: MediaAuthContext,
  constraints: MediaConstraints = {},
): ListMediaModelsResult {
  const available: ListMediaModelsResult["available"] = [];
  const unavailable: ListMediaModelsResult["unavailable"] = [];

  for (const model of MEDIA_MODELS) {
    if (!matchesMediaConstraints(model, constraints)) continue;
    if (!model.implemented) {
      unavailable.push({
        id: model.id,
        label: model.label,
        kind: model.kind,
        reason:
          model.unavailableReason ??
          "Not implemented in generate_media yet.",
      });
      continue;
    }

    const resolved =
      model.provider === "google"
        ? resolveGoogleModel(model, ctx)
        : resolveOpenAiModel(model, ctx);

    if (!resolved) {
      unavailable.push({
        id: model.id,
        label: model.label,
        kind: model.kind,
        reason:
          model.provider === "google"
            ? "Missing GOOGLE_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY"
            : describeOpenAiMediaAuth(ctx),
      });
      continue;
    }

    available.push({
      id: model.id,
      label: model.label,
      kind: model.kind,
      provider: model.provider,
      authPath: authPathLabel(resolved),
      defaultAspectRatio: model.defaultAspectRatio,
      supportedAspectRatios: model.supportedAspectRatios,
    });
  }

  if (!available.length && !unavailable.length) {
    const provider = { openai: "OpenAI", google: "Google" };
    const target = [
      constraints.provider && provider[constraints.provider],
      constraints.kind,
    ].filter(Boolean).join(" ");
    return {
      available,
      unavailable,
      unsupportedReason: `Papr Work has no ${target || "media"} generator registered. This is not a missing key. Ask before changing providers or output types.`,
    };
  }
  return { available, unavailable };
}

export function openAiSizeForAspectRatio(
  aspectRatio: string | undefined,
  modelId: string,
): string {
  const ratio = aspectRatio ?? "1:1";
  if (ratio === "16:9" || ratio === "3:2") return "1536x1024";
  if (ratio === "9:16" || ratio === "2:3") return "1024x1536";
  if (modelId.startsWith("gpt-image-")) return "1024x1024";
  return "1024x1024";
}

export function openAiImageQuality(modelId: string): string {
  if (modelId === "gpt-image-2.5-sunburst") return "high";
  if (modelId.startsWith("gpt-image-2.5-")) return "auto";
  return "medium";
}
