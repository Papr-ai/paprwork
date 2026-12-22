import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conformPlate, type Plate } from "./plate.js";
import { z } from "zod";
const exec = promisify(execFile);
const pixel = z.number().int().min(0).max(1920);
const side = z.number().int().min(2).max(1024);
const readSpec = z.object({
  start_seconds: z.number().min(0).max(60),
  end_seconds: z.number().positive().nullable().optional(),
  modalities: z
    .array(z.enum(["frames", "audio"]))
    .min(1)
    .max(2),
  frames: z
    .object({
      fps: z.number().min(0.1).max(24),
      size: z.object({ width: side, height: side }),
      crop: z
        .object({
          x: pixel,
          y: pixel,
          width: pixel.min(2),
          height: pixel.min(2),
        })
        .nullable()
        .optional(),
    })
    .nullish(),
});
type Samples = {
  frames?: { timestamp_seconds: number; image_url: string }[];
  audio?: { start_seconds: number; audio_url: string };
};
export async function openClip(bytes: Buffer, signal: AbortSignal) {
  if (bytes.length > 24 * 1048576 || bytes.toString("ascii", 4, 8) !== "ftyp")
    throw new Error("Invalid MP4");
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), "papr-clip-"));
  const close = () => rm(dir, { recursive: true, force: true });
  const decoder = [
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    "-f",
    "mov",
    "-enable_drefs",
    "0",
    "-use_absolute_path",
    "0",
    "-i",
    "clip.mp4",
  ];
  const opt = {
    cwd: dir,
    signal,
    timeout: 15000,
    maxBuffer: 1048576,
    killSignal: "SIGKILL" as const,
  };
  try {
    await writeFile(join(dir, "clip.mp4"), bytes, { mode: 0o600, flag: "wx" });
    const { stdout } = await exec(
      "ffprobe",
      [
        ...decoder,
        "-show_entries",
        "stream=codec_type,codec_name,width,height,avg_frame_rate,duration:stream_side_data=rotation",
        "-of",
        "json",
      ],
      opt,
    );
    const streams = JSON.parse(stdout).streams;
    const [v, ...more] = streams.filter((s: any) => s.codec_type === "video");
    if (
      !v ||
      more.length ||
      streams.length > 2 ||
      v.codec_name !== "h264" ||
      streams.some((s: any) => s !== v && s.codec_name !== "aac") ||
      v.side_data_list?.some((s: any) => s.rotation)
    )
      throw Error();
    const { width, height } = v;
    const duration_seconds = Number(v.duration);
    const [n, d] = v.avg_frame_rate.split("/").map(Number);
    const source_fps = n / d;
    if (
      ![width, height].every(
        (k) => Number.isInteger(k) && k > 0 && k <= 1920,
      ) ||
      !(
        duration_seconds > 0 &&
        duration_seconds <= 60 &&
        source_fps > 0 &&
        source_fps <= 60
      )
    )
      throw Error();
    const metadata = {
      width,
      height,
      source_fps,
      duration_seconds,
      has_audio: streams.length === 2,
    };
    async function read(raw: Record<string, unknown>): Promise<Samples> {
      const {
        frames,
        modalities,
        start_seconds: start,
        end_seconds,
      } = readSpec.parse(raw);
      const stop = Math.min(end_seconds ?? duration_seconds, duration_seconds);
      const span = stop - start;
      if (span < 0.0125 || span > 12) throw Error();
      const io = await mkdtemp(join(dir, "sample-"));
      const ff = (args: string[]) =>
        exec("ffmpeg", ["-nostdin", "-threads", "2", ...decoder, ...args], opt);
      const sample: Samples = {};
      try {
        if (modalities.includes("frames")) {
          if (!frames) throw Error();
          const { fps, crop: c, size: s } = frames;
          const count = Math.ceil(span * fps - 1e-8);
          if (count < 1 || count > 16) throw Error();
          if (c && (c.x + c.width > width || c.y + c.height > height))
            throw Error();
          const crop = c
            ? `crop=${c.width}:${c.height}:${c.x}:${c.y}:exact=1,`
            : "";
          // Trim in source time before resampling. Never interpret model strings as filter syntax.
          await ff([
            "-an",
            "-vf",
            `trim=start=${start}:end=${stop},setpts=PTS-STARTPTS,${crop}fps=${fps}:round=up,scale=${s.width}:${s.height}:flags=area`,
            "-fps_mode",
            "passthrough",
            "-frames:v",
            String(count),
            "-q:v",
            "3",
            join(io, "f%02d.jpg"),
          ]);
          sample.frames = [];
          for (let i = 0; i < count; i++) {
            const jpeg = await readFile(
              join(io, `f${String(i + 1).padStart(2, "0")}.jpg`),
            );
            sample.frames.push({
              timestamp_seconds: start + i / fps,
              image_url: "data:image/jpeg;base64," + jpeg.toString("base64"),
            });
          }
        }
        if (modalities.includes("audio") && metadata.has_audio) {
          const path = join(io, "segment.wav");
          await ff([
            "-ss",
            String(start),
            "-t",
            String(span),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            path,
          ]);
          const wav = await readFile(path);
          const data = wav.indexOf("data");
          if (data < 0 || wav.length - data - 8 < 400) throw Error();
          sample.audio = {
            start_seconds: start,
            audio_url: "data:audio/wav;base64," + wav.toString("base64"),
          };
        }
        return sample;
      } finally {
        await rm(io, { force: true, recursive: true });
      }
    }
    return {
      metadata,
      close,
      plate: async (spec: Plate) => {
        try {
          return await conformPlate(
            spec,
            duration_seconds,
            dir,
            decoder,
            signal,
          );
        } catch {
          throw new Error("Cannot prepare this background");
        }
      },
      read: async (raw: Record<string, unknown>) => {
        try {
          return await read(raw);
        } catch {
          throw new Error("Unavailable media range");
        }
      },
    };
  } catch {
    await close();
    throw new Error("Unsupported clip");
  }
}
