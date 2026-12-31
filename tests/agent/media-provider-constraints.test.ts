import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateMediaTool,
  listMediaModelsTool,
} from "../../src/core/tools/generateMedia.js";
import { loadMediaAuthContext } from "../../src/gateway/services/mediaGeneration/mediaAuth.js";
import { generateMediaBytes } from "../../src/gateway/services/mediaGeneration/providers.js";
import { persistGeneratedMedia } from "../../src/gateway/services/mediaGeneration/storage.js";
import {
  listMediaModels,
  resolveMediaModel,
} from "../../src/gateway/services/mediaGeneration/models.js";

vi.mock("../../src/gateway/services/mediaGeneration/mediaAuth.js", () => ({
  loadMediaAuthContext: vi.fn(),
  describeOpenAiMediaAuth: () => "missing OpenAI auth",
}));
vi.mock("../../src/gateway/services/mediaGeneration/providers.js", () => ({
  generateMediaBytes: vi.fn(),
}));
vi.mock("../../src/gateway/services/mediaGeneration/storage.js", () => ({
  persistGeneratedMedia: vi.fn(),
}));

const requested = { kind: "video", provider: "openai" } as const;
const both = { googleApiKey: "test-google", openaiPlatformKey: "test-openai" };
const omni = "gemini-omni-1.1-flash";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadMediaAuthContext).mockResolvedValue(both);
});

describe("media discovery", () => {
  it("keeps the requested provider and kind through both tool schemas", () => {
    expect(listMediaModelsTool.inputSchema?.parse(requested)).toEqual(
      requested,
    );
    const args = { ...requested, prompt: "A sunrise", modelId: omni };
    expect(generateMediaTool.inputSchema?.parse(args)).toEqual(args);
  });

  it("distinguishes a missing generator from missing credentials", async () => {
    const result = await listMediaModelsTool.execute!(requested, {});
    expect(result).toMatchObject({
      success: true,
      data: {
        available: [],
        unavailable: [],
        unsupportedReason: expect.stringMatching(/no OpenAI video generator/i),
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/google|gemini|test-openai/i);
    expect(loadMediaAuthContext).not.toHaveBeenCalled();
  });

  it("keeps a no-argument discovery call compatible", async () => {
    const result = await listMediaModelsTool.execute!({}, {});
    expect(result).toMatchObject({
      success: true,
      data: listMediaModels(both),
    });
    expect(loadMediaAuthContext).toHaveBeenCalledOnce();
  });

  it("does not suggest an unrelated credential when no keys are set", () => {
    expect(listMediaModels({}, requested)).toEqual(
      listMediaModels(both, requested),
    );
  });

  it("filters unavailable rows too, keeping the setup hint only for a supported provider", () => {
    const result = listMediaModels({}, { kind: "video", provider: "google" });
    expect(result.available).toEqual([]);
    expect(result.unavailable).toMatchObject([
      { id: omni, reason: expect.stringContaining("GOOGLE_API_KEY") },
    ]);
    expect(result.unsupportedReason).toBeUndefined();
  });

  it("leaves unfiltered discovery intact and supports single filters", () => {
    const all = listMediaModels(both);
    expect(all.available.some((m) => m.id === omni)).toBe(true);
    expect(listMediaModels(both, { provider: "openai" }).available).toEqual(
      all.available.filter((m) => m.provider === "openai"),
    );
    expect(listMediaModels(both, { kind: "video" }).available).toEqual(
      all.available.filter((m) => m.kind === "video"),
    );
  });
});

describe("media generation", () => {
  it.each(["gpt-6-3-astra", "gpt-6.3-astra", "gpt-5-6-sol"])(
    "explains the chat model %s",
    (id) => {
      const result = resolveMediaModel(id, both);
      expect(result.error).toMatch(/chat model/i);
      expect(result.error).not.toMatch(/GOOGLE_API_KEY|unknown model/i);
      expect(result.model).toBeUndefined();
    },
  );

  it.each([omni, "veo-3.1-generate-preview", "gpt-image-2", "gpt-6.3-astra"])(
    "rejects %s for an OpenAI-only video before auth, generation or storage",
    async (modelId) => {
      await expect(
        generateMediaTool.execute!(
          { ...requested, modelId, prompt: "Sunrise" },
          {},
        ),
      ).rejects.toThrow(/chat model|does not match/i);
      expect(loadMediaAuthContext).not.toHaveBeenCalled();
      expect(generateMediaBytes).not.toHaveBeenCalled();
      expect(persistGeneratedMedia).not.toHaveBeenCalled();
    },
  );

  it("keeps a genuinely unknown ID distinct from a recognized chat model", () => {
    expect(resolveMediaModel("not-a-model", both).error).toMatch(
      /unknown model/i,
    );
  });

  it("keeps existing unconstrained calls working", async () => {
    vi.mocked(generateMediaBytes).mockRejectedValueOnce(
      new Error("provider stub reached"),
    );
    await expect(
      generateMediaTool.execute!({ modelId: omni, prompt: "Sunrise" }, {}),
    ).rejects.toThrow(/provider stub reached/);
    expect(generateMediaBytes).toHaveBeenCalledTimes(1);
    expect(persistGeneratedMedia).not.toHaveBeenCalled();
  });

  it("still accepts an explicitly matching video provider and its old model alias", async () => {
    vi.mocked(generateMediaBytes).mockResolvedValue({
      bytes: Buffer.from("stub"),
      mimeType: "video/mp4",
      suggestedExtension: "mp4",
    });
    vi.mocked(persistGeneratedMedia).mockResolvedValue({
      kind: "video",
      modelId: omni,
      localPath: "mock.mp4",
      fileName: "mock.mp4",
      sha256Prefix: "stub",
      sizeBytes: 4,
      mimeType: "video/mp4",
    });
    const result = await generateMediaTool.execute!(
      {
        kind: "video",
        provider: "google",
        modelId: "veo-3.1-generate-preview",
        prompt: "Sunrise",
      },
      {},
    );
    expect(result).toMatchObject({
      success: true,
      data: { kind: "video", modelId: omni },
    });
    expect(generateMediaBytes).toHaveBeenCalledTimes(1);
    expect(persistGeneratedMedia).toHaveBeenCalledTimes(1);
  });
});
