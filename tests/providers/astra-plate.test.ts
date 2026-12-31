import express from "express";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import {
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { registerAstraStudio } from "../../src/gateway/services/astra/route";
import { MODEL, request } from "../../src/gateway/services/astra/contracts";
import { openClip } from "../../src/gateway/services/astra/localMedia";
const { select, approve, signIn, key, respond } = vi.hoisted(() => ({
  select: vi.fn(),
  approve: vi.fn(),
  signIn: vi.fn(),
  key: vi.fn(),
  respond: vi.fn(),
}));
vi.mock("../../src/gateway/services/astra/consent.js", () => ({
  select,
  approve,
}));
vi.mock("../../src/gateway/services/llm/modelCall.js", () => ({
  callAstraProgram: signIn,
}));
vi.mock("../../src/gateway/services/astra/provider.js", () => ({
  platformKey: key,
  respond,
  measure: () => ({
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  }),
}));
const plate = { ratio: "16:9", frames: 24, mode: "local" } as const;
const scene = {
  protocol: 2,
  kind: "scene",
  model: MODEL,
  prompt: "Stage a cube",
  system: "Solid/2",
  route: "sign-in",
  level: "max",
  plate,
};
const paid = {
  ...scene,
  route: "api-key",
  schema: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
};
const guided = { ...paid, plate: { ...plate, mode: "guided" } };
const answer = {
  output: [
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "{}" }],
    },
  ],
};
const read = {
  type: "video_read_call",
  call_id: "read",
  video_id: "clip",
  execution: "client",
  start_seconds: 0,
  end_seconds: 1,
  modalities: ["frames"],
  frames: { fps: 2, size: { width: 64, height: 36 } },
};
const usable =
  ["ffprobe", "ffmpeg"].every(
    (cmd) => spawnSync(cmd, ["-version"]).status === 0,
  ) &&
  spawnSync("ffmpeg", ["-hide_banner", "-encoders"]).stdout?.includes(
    "libx264",
  );
it("rejects arbitrary file sources, overlong shots, and unsupported guidance", () => {
  for (const bad of [
    { ...scene, plate: guided.plate },
    { ...guided, level: "persistent" },
    ...[
      { path: "/secret" },
      { frames: 11 },
      { frames: 289 },
      { frames: 12.5 },
      { ratio: "square" },
      { mode: "url" },
    ].map((delta) => ({ ...scene, plate: { ...plate, ...delta } })),
  ])
    expect(request.safeParse(bad).success).toBe(false);
});
describe.runIf(usable)(
  "installed Studio route with synthetic H.264/AAC and real frame reads",
  () => {
    let server: Server, url: string, clip: Buffer;
    const send = (body: object, headers: Record<string, string> = {}) =>
      fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-papr-program": "2",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    beforeAll(async () => {
      const dir = mkdtempSync(join(tmpdir(), "plate-test-"));
      try {
        const p = join(dir, "input.mp4");
        execFileSync("ffmpeg", [
          "-v",
          "error",
          "-nostdin",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=s=320x240:r=30:d=2",
          "-f",
          "lavfi",
          "-i",
          "sine=duration=2",
          "-metadata",
          "title=not-for-output",
          "-c:v",
          "libx264",
          "-c:a",
          "aac",
          p,
        ]);
        clip = readFileSync(p);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const app = express();
      app.use(express.json());
      registerAstraStudio(app);
      await new Promise<void>((ok) => {
        server = app.listen(0, "127.0.0.1", ok);
      });
      const addr = server.address();
      if (!addr || typeof addr === "string") throw Error();
      url = `http://127.0.0.1:${addr.port}/api/llm/astra-studio`;
    });
    afterAll(() => {
      server?.close();
    });
    beforeEach(() => {
      vi.resetAllMocks();
      select.mockResolvedValue(clip);
      signIn.mockResolvedValue({ text: "{}" });
      key.mockResolvedValue("offline");
    });
    afterEach(() => vi.unstubAllEnvs());
    it("denies cloud and browser access before a picker", async () => {
      expect((await send(scene, { origin: "http://localhost" })).status).toBe(
        403,
      );
      vi.stubEnv("GATEWAY_MODE", "cloud_agent");
      expect((await send(scene)).status).toBe(403);
      expect(select).not.toHaveBeenCalled();
    });
    it("stops before credentials or inference on cancelled picker or short clip", async () => {
      select.mockRejectedValueOnce(Error("private path"));
      const res = await send(scene);
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain("private path");
      expect(
        (await send({ ...guided, plate: { ...guided.plate, frames: 49 } }))
          .status,
      ).toBe(502);
      expect(signIn).not.toHaveBeenCalled();
      expect(key).not.toHaveBeenCalled();
      expect(respond).not.toHaveBeenCalled();
    });
    it("sends text only on sign-in; returns exactly the cropped silent shot to the job", async () => {
      const res = await send(scene);
      expect(res.status).toBe(200);
      const out = await res.json();
      expect(signIn).toHaveBeenCalledWith(
        scene.prompt,
        scene.system,
        expect.any(AbortSignal),
        "max",
      );
      expect(key).not.toHaveBeenCalled();
      const bytes = Buffer.from(out.plate, "base64");
      expect(bytes.includes("not-for-output")).toBe(false);
      const c = await openClip(bytes, AbortSignal.timeout(10000));
      try {
        expect(c.metadata).toMatchObject({
          has_audio: false,
          width: 704,
          height: 396,
          duration_seconds: 1,
          source_fps: 24,
        });
      } finally {
        await c.close();
      }
    });
    it.each([
      ["9:16", 396, 704],
      ["1:1", 720, 720],
    ] as const)(
      "keeps %s private on paid text-only creation",
      async (ratio, width, height) => {
        respond.mockResolvedValueOnce(answer);
        const r = await send({ ...paid, plate: { ...plate, ratio } });
        expect(r.status).toBe(200);
        const out = await r.json();
        expect(approve.mock.calls[0][0]).not.toHaveProperty("video");
        const body = respond.mock.calls[0][2];
        expect(body.tools).toEqual([]);
        expect(JSON.stringify(body)).not.toContain(out.plate);
        const c = await openClip(
          Buffer.from(out.plate, "base64"),
          AbortSignal.timeout(10000),
        );
        try {
          expect(c.metadata).toMatchObject({ width, height, has_audio: false });
        } finally {
          await c.close();
        }
      },
    );
    it("requires native approval for guidance and never falls back", async () => {
      approve.mockRejectedValueOnce(Error("cancelled"));
      expect((await send(guided)).status).toBe(502);
      expect(respond).not.toHaveBeenCalled();
      expect(signIn).not.toHaveBeenCalled();
    });
    it("guided reads are from the scoped silent copy only; require actual sample coverage", async () => {
      respond.mockResolvedValueOnce(answer);
      expect((await send(guided)).status).toBe(502);
      respond
        .mockResolvedValueOnce({ output: [read] })
        .mockResolvedValueOnce(answer);
      const r = await send(guided);
      expect(r.status).toBe(200);
      const out = await r.json();
      expect(out.coverage[0].frames).toEqual([0, 0.5]);
      expect(approve.mock.calls[1][0].guidedPlate).toBe(true);
      const wire = JSON.stringify(respond.mock.calls[2][2]);
      expect(wire).toContain("data:image/jpeg");
      expect(wire).not.toContain("audio_url");
      expect(wire).not.toContain(out.plate);
      expect(wire).not.toContain(clip.toString("base64"));
      expect(signIn).not.toHaveBeenCalled();
    });
  },
);
