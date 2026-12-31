import express from "express";
import type { Server } from "node:http";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { registerModelCallRoutes } from "../../src/gateway/services/llm/registerModelCallRoutes.js";

const { login, generate } = vi.hoisted(() => ({
  login: vi.fn(),
  generate: vi.fn(),
}));
vi.mock("../../src/gateway/utils/keyResolver.js", () => ({
  getProviderAuthForModel: login,
}));
vi.mock("../../src/gateway/utils/resolveJobProviderModel.js", () => ({
  normalizeChatGptOAuthToken: (s: string) => s,
}));
vi.mock("@mariozechner/pi-ai", () => ({
  getModel: () => ({ id: "old-template", input: ["text", "image"] }),
  completeSimple: generate,
}));
vi.mock("../../src/gateway/services/CostCalculation.js", () => ({
  calculateCostWithCache: () => 0,
}));

const model = "gpt-6.3-astra";
const input = { model, prompt: "A small light", system: "Motion/1" };
let server: Server;
let url: string;
const post = (body: object, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Papr-Program": "1",
      ...headers,
    },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  registerModelCallRoutes(app);
  await new Promise<void>((ok) => {
    server = app.listen(0, "127.0.0.1", ok);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No port");
  url = `http://127.0.0.1:${address.port}/api/llm/astra-program`;
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  vi.resetAllMocks();
  login.mockResolvedValue({ type: "oauth", token: "test-sign-in" });
  generate.mockResolvedValue({
    model,
    content: [{ type: "text", text: "{}" }],
    stopReason: "stop",
  });
});

describe("Astra motion program transport", () => {
  it("probe does not generate or disclose an account", async () => {
    expect(await (await post({ probe: true, model })).json()).toEqual({
      model,
      route: "sign-in",
      protocol: 1,
    });
    expect(generate).not.toHaveBeenCalled();
  });
  it("rejects browser origins, other model ids and long requests before auth", async () => {
    expect((await post(input, { Origin: "https://example.org" })).status).toBe(
      403,
    );
    expect((await post({ ...input, model: "another" })).status).toBe(400);
    expect((await post({ ...input, prompt: "a".repeat(6001) })).status).toBe(
      400,
    );
    expect(login).not.toHaveBeenCalled();
  });
  it("uses only the requested ID and sign-in, even if the registry lacks an entry", async () => {
    expect(await (await post(input)).json()).toMatchObject({
      model,
      route: "sign-in",
      provider: "openai",
      retries: [],
      text: "{}",
    });
    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0][0].id).toBe(model);
  });
  it("never crosses a billing or plan boundary", async () => {
    const claim = {
      "https://api.openai.com/auth": { chatgpt_plan_type: "free" },
    };
    const token = `a.${Buffer.from(JSON.stringify(claim)).toString("base64url")}.c`;
    for (const credential of [
      null,
      { type: "apiKey", key: "test-key" },
      { type: "oauth", token },
    ]) {
      login.mockResolvedValue(credential);
      expect((await post(input)).ok).toBe(false);
    }
    expect(generate).not.toHaveBeenCalled();
  });
  it("doesn't run another provider on failure or accept the wrong model", async () => {
    generate.mockRejectedValueOnce(
      new Error("429 rate limit sensitive message"),
    );
    const result = await post(input);
    expect(result.status).toBe(502);
    expect(await result.text()).not.toContain("sensitive");
    expect(generate).toHaveBeenCalledOnce();
    generate.mockResolvedValue({
      model: "other",
      stopReason: "stop",
      content: [],
    });
    expect((await post(input)).ok).toBe(false);
    expect(generate).toHaveBeenCalledTimes(2);
  });
});

describe("v2 Studio isolation", () => {
  const call = (overrides = {}, headers: Record<string, string> = {}) =>
    fetch(url.replace("astra-program", "astra-studio"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Papr-Program": "2",
        ...headers,
      },
      body: JSON.stringify({
        ...input,
        protocol: 2,
        kind: "scene",
        route: "sign-in",
        level: "max",
        ...overrides,
      }),
    });
  it("forwards the requested effort in the final payload and never enables tools", async () => {
    expect(await (await call()).json()).toMatchObject({
      model,
      level: "max",
      route: "sign-in",
      protocol: 2,
    });
    const [, context, opts] = generate.mock.calls[0];
    expect(context.tools).toBeUndefined();
    expect(
      await opts.onPayload({ model, reasoning: { effort: "high" } }, {}),
    ).toMatchObject({ model, reasoning: { effort: "max" } });
  });
  it("fails closed on mismatched capabilities and browser calls", async () => {
    for (const bad of [
      { level: "persistent" },
      { level: "pro" },
      { route: "papr-proxy" },
      { kind: "review" },
      { protocol: 1 },
      { model: "gpt-6-astra" },
    ])
      expect((await call(bad)).status).toBe(400);
    expect((await call({}, { Origin: "https://example.invalid" })).status).toBe(
      403,
    );
    expect((await call({}, { "X-Papr-Program": "1" })).status).toBe(403);
    expect(login).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("signed-in Cinema visual direction", () => {
  const send = (body: object, extra = {}) => fetch(url.replace('astra-program','astra-studio'), {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-Papr-Program': '2', ...extra },
  });
  const d = { ...input, protocol: 2, kind: 'dailies', consent: 'rendered-stills/v1', level: 'high', route: 'sign-in' };
  it('sends one sanitized JPEG in the pinned OAuth user message and refuses a dropped image', async () => {
    const {default: sharp} = await import('sharp');
    const bytes = await sharp({create:{width:1024,height:1024,channels:3,background:'navy'}}).withMetadata().jpeg().toBuffer();
    const r = await send({...d, sheet:bytes.toString('base64')});
    expect(r.status).toBe(200);
    const receipt = await r.json();
    const [,ctx,opts] = generate.mock.calls[0];
    const [,photo] = ctx.messages[0].content;
    expect(photo.mimeType).toBe('image/jpeg');
    expect((await sharp(Buffer.from(photo.data,'base64')).metadata()).exif).toBeUndefined();
    expect(receipt.sentSha256).not.toBe(receipt.sheetSha256);
    expect(receipt.authType).toBe('oauth');
    await expect(opts.onPayload({input:[]})).rejects.toThrow(/missing/);
    await expect(opts.onPayload({input:[{role:'user',content:[{type:'input_image',image_url:'data:image/jpeg;base64,'+photo.data}]}]})).resolves.toBeTruthy();
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it('rejects malformed data, browser calls, mode mixing and missing consent before model access', async () => {
    const base = {...d,sheet:'A'.repeat(256)};
    for (const over of [{route:'api-key'}, {consent:undefined}, {level:'persistent'}, {plate:{}}, {path:'/tmp/x'}, {sheet:'http://example.org'}]) {
      expect((await send({...base,...over})).status).toBe(400);
    }
    expect((await send(base,{origin:'http://localhost'})).status).toBe(403);
    expect((await send(base)).ok).toBe(false);
    expect(login).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
});
