import { createProxyModel } from "../../src/gateway/utils/paprProxyProvider";
import { afterEach, it, expect, vi } from "vitest";
import { getModel, completeSimple } from "@mariozechner/pi-ai";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText } from "ai";
import { CHAT_MODELS } from "../../ui/constants/models";
import { buildAgentConfig } from "../../ui/utils/buildAgentConfig";
import {
  normalizeOpenAIModelId,
  openAIReasoningOptions,
} from "../../src/gateway/utils/modelNormalizer";
import { augmentPiAiCodexStreamOptions } from "../../src/gateway/services/providers/piAiCodexResponsesLite";
import { resolveEffectiveContextWindow } from "../../src/gateway/services/agent/contextBudget";
const picker = CHAT_MODELS.find((m) => m.id === "gpt-6-3-astra")!;
afterEach(() => vi.unstubAllGlobals());
it.each(["high", "max"] as const)(
  "400K and %s: inspect both adapters before network",
  async (effort) => {
    const settings = {
      contextLimit: 400000,
      effort,
      fast: false,
      thinking: true,
    };
    const config = buildAgentConfig({
      model: picker,
      systemPrompt: "fixture",
      settings,
      authType: "oauth",
    });
    const id = normalizeOpenAIModelId(config.model);
    expect(
      resolveEffectiveContextWindow(
        "openai",
        config.model,
        config.contextLimit,
      ),
    ).toBe(400000);
    expect(config.reasoning?.effort).toBe(effort);
    const claim = Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_account_id: "fixture" },
      }),
    ).toString("base64");
    const network = vi.fn(() => {
      throw Error("blocked in test");
    });
    vi.stubGlobal("fetch", network);
    let request: Record<string, any> | undefined;
    const opts = augmentPiAiCodexStreamOptions(id, {
      apiKey: `a.${claim}.b`,
      sessionId: "local",
      reasoning: config.reasoning!.effort,
      onPayload: (payload) => {
        request = payload;
        throw Error("stop before send");
      },
    });
    const sample = getModel("openai-codex", "gpt-5.4");
    await completeSimple(
      { ...sample, id },
      { messages: [{ role: "user", content: "test", timestamp: 1 }] },
      opts as any,
    ).catch(() => {});
    expect(network).not.toHaveBeenCalled();
    expect(request).toMatchObject({
      model: "gpt-6.3-astra",
      reasoning: { effort },
      store: false,
    });
    const config2 = buildAgentConfig({
      model: picker,
      systemPrompt: "fixture",
      settings,
      authType: "apiKey",
    });
    const intercepted = vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      request = body;
      return new Response("{}", { status: 400 });
    });
    const client = createOpenAI({ apiKey: "test-only", fetch: intercepted });
    request = undefined;
    await generateText({
      model: client.responses(id),
      prompt: "fixture",
      maxRetries: 0,
      providerOptions: {
        openai: {
          ...openAIReasoningOptions(config2.reasoning!.effort, config2.model),
        },
      },
    }).catch(() => {});
    expect(intercepted).toHaveBeenCalledOnce();
    expect(request).toMatchObject({ model: id, reasoning: { effort } });
    expect(request).not.toHaveProperty("contextLimit");
    // Exercise the actual proxy factory, with the network still stubbed.
    const proxyFetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(String(url)).toMatch(/openai\/responses$/);
      request = JSON.parse(String(init?.body));
      return new Response("{}", { status: 400 });
    });
    vi.stubGlobal("fetch", proxyFetch);
    request = undefined;
    const model = await createProxyModel(
      "openai",
      config.model,
      "fixture-only",
    );
    await generateText({
      model,
      prompt: "fixture",
      maxRetries: 0,
      providerOptions: { openai: openAIReasoningOptions(effort, config.model) },
    }).catch(() => {});
    expect(proxyFetch).toHaveBeenCalledOnce();
    expect(request).toMatchObject({ model: id, reasoning: { effort } });
    expect(openAIReasoningOptions("high", "gpt-5.4")).toEqual({
      reasoningEffort: "high",
    });
  },
);
