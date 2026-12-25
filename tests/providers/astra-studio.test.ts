import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  makeBody,
  MODEL,
  request,
  userInput,
} from "../../src/gateway/services/astra/contracts";
import {
  measure,
  platformKey,
  respond,
} from "../../src/gateway/services/astra/provider";
import { native } from "../../src/gateway/services/astra/session";
import { studioEnabled } from "../../src/core/tools/astraReview";
const { keys, approve, read, close } = vi.hoisted(() => ({
  keys: vi.fn(),
  approve: vi.fn(),
  read: vi.fn(),
  close: vi.fn(),
}));
vi.mock("../../src/gateway/utils/keyResolver.js", () => ({ getApiKeys: keys }));
vi.mock("../../src/gateway/services/astra/consent.js", () => ({
  approve,
  select: vi.fn(),
}));
vi.mock("../../src/gateway/services/astra/localMedia.js", () => ({
  openClip: async () => ({ metadata: { width: 1280 }, read, close }),
}));
const signal = new AbortController().signal;
const spec = { prompt: "Inspect", level: "max" as const };
const video = { ...spec, video: Buffer.from("original movie") };
const request0 = {
  protocol: 2,
  kind: "scene",
  system: "draw",
  route: "sign-in",
  model: MODEL,
  ...spec,
};
const fetcher = vi.fn();
const item = {
  type: "message",
  role: "assistant",
  phase: "final_answer",
  content: [{ type: "output_text", text: "review" }],
};
const meta = {
  type: "video_metadata_call",
  execution: "client",
  call_id: "meta",
  video_id: "clip",
};
const cut = {
  ...meta,
  type: "video_read_call",
  call_id: "read",
  compression: 0.05,
};
function send(...output: unknown[]) {
  fetcher.mockResolvedValueOnce(
    Response.json({
      status: "completed",
      model: MODEL,
      output,
      usage: { input_tokens: 100, output_tokens: 25 },
    }),
  );
}
const body = (i: number) => JSON.parse(fetcher.mock.calls[i][1].body);
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetcher);
  keys.mockResolvedValue({
    OPENAI_API_KEY: ["sk", "test", "nonfunctional"].join("-"),
  });
  approve.mockResolvedValue(undefined);
  read.mockResolvedValue({
    frames: [
      { image_url: "data:image/jpeg;base64,WA==", timestamp_seconds: 1 },
    ],
  });
});
afterEach(() => vi.unstubAllGlobals());
it("gates the tool to desktop Astra only", () => {
  expect(studioEnabled("openai", "gpt-6-3-astra", "darwin")).toBe(true);
  for (const name of ["gpt-6-astra", "gpt-5.4", "other"])
    expect(studioEnabled("openai", name, "darwin")).toBe(false);
  expect(studioEnabled("openai", MODEL, "darwin", "cloud_agent")).toBe(false);
  expect(studioEnabled("anthropic", MODEL, "darwin")).toBe(false);
});
it("uses strict Responses schema and mutually exclusive persistent mode", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: { a: { type: "string" } },
    required: ["a"],
  };
  const b = makeBody({ ...spec, level: "persistent", schema }, userInput(spec));
  expect(b).toMatchObject({
    model: MODEL,
    store: false,
    background: true,
    reasoning: { experimental: { persistent: { deadline: "24h" } } },
    tools: [{ type: "clock" }],
    text: { format: { type: "json_schema", strict: true, schema } },
  });
  expect(b.reasoning).not.toHaveProperty("effort");
  expect(makeBody(spec, []).reasoning).toEqual({ effort: "max" });
  expect(request.safeParse(request0).success).toBe(true);
  for (const invalid of [
    { level: "persistent" },
    { schema },
    { model: "gpt-6-astra" },
    { route: "api-key" },
    { tools: ["shell"] },
  ])
    expect(request.safeParse({ ...request0, ...invalid }).success).toBe(false);
});
it("replays output in order, returns matching ids and requested samples only", async () => {
  const reasoning = { type: "reasoning", encrypted_content: "cipher" };
  send(reasoning, meta);
  send(cut);
  send(item);
  const result = await native({ ...video, audio: Buffer.from("wave") }, signal);
  expect(result.text).toBe("review");
  expect(result.usage.outputTokens).toBe(75);
  expect(result.coverage[0].frames).toEqual([1]);
  expect(body(0).tools).toEqual([{ type: "video_read", execution: "client" }]);
  expect(body(0).input[0].content.slice(0, 2)).toEqual([
    { type: "input_video_reference", execution: "client", video_id: "clip" },
    { type: "input_audio", audio_url: "data:audio/wav;base64,d2F2ZQ==" },
  ]);
  expect(body(1).input.slice(1)).toEqual([
    reasoning,
    meta,
    {
      type: "video_metadata_call_output",
      call_id: "meta",
      execution: "client",
      output: { width: 1280 },
    },
  ]);
  expect(body(2).input.at(-1)).toMatchObject({
    type: "video_read_call_output",
    call_id: "read",
    output: { frames: [{ timestamp_seconds: 1 }] },
  });
  expect(JSON.stringify(body(2))).not.toContain(video.video.toString("base64"));
  expect(close).toHaveBeenCalledOnce();
  expect(approve).toHaveBeenCalledOnce();
});
it("does not claim review without samples", async () => {
  send(item);
  await expect(native(video, signal)).rejects.toThrow();
  expect(close).toHaveBeenCalledOnce();
});
it("blocks foreign references and duplicate calls", async () => {
  send({ ...cut, video_id: "other" });
  await expect(native(video, signal)).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
  send(cut, cut);
  await expect(native(video, signal)).rejects.toThrow();
  expect(read).toHaveBeenCalledOnce();
});
it("stops without billing if cancelled or not a platform key", async () => {
  approve.mockRejectedValueOnce(Error());
  await expect(native(video, signal)).rejects.toThrow();
  keys.mockResolvedValue({ OPENAI_API_KEY: "eyJ.fake.token" });
  await expect(platformKey()).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});
it("does not expose upstream errors or retry", async () => {
  fetcher.mockResolvedValueOnce(new Response("secret", { status: 429 }));
  await expect(native(spec, signal)).rejects.toThrow("provider");
  expect(fetcher).toHaveBeenCalledOnce();
});
it("rejects partial or wrong provider results", async () => {
  for (const wrong of [{ model: "gpt-5.4" }, { status: "incomplete" }]) {
    fetcher.mockResolvedValueOnce(
      Response.json({
        model: MODEL,
        status: "completed",
        output: [item],
        ...wrong,
      }),
    );
    await expect(respond("fake", signal, {})).rejects.toThrow();
  }
});
it("accounts for actual input including cache and reasoning once per response", () => {
  expect(
    measure({
      input_tokens: 272001,
      input_tokens_details: { cached_tokens: 200000, cache_write_tokens: 1 },
      output_tokens: 100,
    }).costUsd,
  ).toBeCloseTo(1.31802, 7);
});
it("charges only the 12h part at the extended write rate", () => {
  expect(
    measure({
      input_tokens: 12000,
      output_tokens: 0,
      input_tokens_details: {
        cached_tokens: 4000,
        cache_write_tokens: 7000,
        cache_write_tokens_details: { ttl_12h_tokens: 4000 },
      },
    }).costUsd,
  ).toBeCloseTo(0.1196, 7);
});
it("waits for the same background id and handles a hosted clock without a tool reply", async () => {
  const id = "resp_fixture";
  fetcher
    .mockResolvedValueOnce(Response.json({ id, status: "queued" }))
    .mockResolvedValueOnce(
      Response.json({
        id,
        model: MODEL,
        status: "completed",
        output: [
          { type: "reasoning_deadline" },
          { type: "clock_call" },
          { type: "clock_call_output" },
          item,
        ],
        usage: { input_tokens: 130, output_tokens: 15 },
      }),
    );
  const result = await native({ ...spec, level: "persistent" }, signal);
  expect(result.text).toBe("review");
  expect(fetcher.mock.calls[1][0]).toMatch(/responses\/resp_fixture$/);
  expect(fetcher.mock.calls[1][1].method).toBe("GET");
}, 10000);
it("cancels only the pending provider job on abort", async () => {
  const ctrl = new AbortController();
  fetcher
    .mockResolvedValueOnce(
      Response.json({ id: "resp_cancel", status: "in_progress" }),
    )
    .mockResolvedValueOnce(Response.json({}));
  const work = respond("fake", ctrl.signal, { background: true });
  ctrl.abort();
  await expect(work).rejects.toThrow();
  expect(fetcher.mock.calls.at(-1)?.[0]).toMatch(/resp_cancel\/cancel$/);
});
