import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openClip } from "../../src/gateway/services/astra/localMedia";
const usable = ["ffmpeg", "ffprobe"].every(
  (c) => spawnSync(c, ["-version"]).status === 0,
);
describe.runIf(usable)("local bounded MP4 reads", () => {
  let c: Awaited<ReturnType<typeof openClip>>;
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "papr-test-"));
    try {
      const path = join(dir, "source.mp4");
      execFileSync("ffmpeg", [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x480:duration=5:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=5",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-c:a",
        "aac",
        path,
      ]);
      c = await openClip(readFileSync(path), AbortSignal.timeout(30000));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
  afterAll(async () => {
    await c?.close();
    await c?.close();
  });
  const base = {
    start_seconds: 1,
    end_seconds: 3,
    modalities: ["audio", "frames"],
    frames: {
      fps: 2,
      size: { width: 320, height: 240 },
      crop: { x: 10, y: 20, width: 400, height: 300 },
    },
  };
  it("reads the requested interval, source crop, timestamp order and sound", async () => {
    expect(c.metadata).toMatchObject({
      has_audio: true,
      width: 640,
      height: 480,
      source_fps: 30,
    });
    const r = await c.read(base);
    expect(r.frames?.map((f) => f.timestamp_seconds)).toEqual([1, 1.5, 2, 2.5]);
    expect(r.audio?.start_seconds).toBe(1);
    expect(r.audio?.audio_url).toMatch(/^data:audio\/wav;base64,UklG/);
    expect(r.frames?.[0].image_url).toMatch(/^data:image\/jpeg;base64,\/9j/);
  });
  it.each([
    { start_seconds: Infinity },
    { start_seconds: -1 },
    { start_seconds: 3 },
    { modalities: ["files"] },
    { frames: { ...base.frames, fps: 24 } },
    { frames: { ...base.frames, crop: { ...base.frames.crop, x: 610 } } },
    { frames: { ...base.frames, size: { width: 1025, height: 10 } } },
  ])("rejects out of bounds %#", async (bad) => {
    await expect(c.read({ ...base, ...bad })).rejects.toThrow("Unavailable");
  });
  it("rejects nonvideo and oversize before decoding", async () => {
    for (const n of [12, 25 * 1048576])
      await expect(
        openClip(Buffer.alloc(n), new AbortController().signal),
      ).rejects.toThrow("Invalid");
  });
});
