import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

// Exact delivery ratios with even dimensions for H.264 4:2:0. This copy is
// returned to the local renderer, never used as an upload or a file handle.
const sizes = {
  "16:9": [704, 396],
  "9:16": [396, 704],
  "1:1": [720, 720],
} as const;
export const plateSpec = z.strictObject({
  ratio: z.enum(["16:9", "9:16", "1:1"]),
  frames: z.number().int().min(12).max(288),
  mode: z.enum(["local", "guided"]),
});
export type Plate = z.infer<typeof plateSpec>;
const exec = promisify(execFile);
const limit = 3 * 1048576;

/** Internal to openClip: the input has already passed the native MP4 checks. */
export async function conformPlate(
  spec: Plate,
  duration: number,
  dir: string,
  decoder: string[],
  signal: AbortSignal,
) {
  const { ratio, frames } = plateSpec.parse(spec);
  if (duration + 1e-5 < frames / 24) throw Error("short clip");
  const [w, h] = sizes[ratio];
  const opt = {
    cwd: dir,
    signal,
    timeout: 30000,
    maxBuffer: 65536,
    killSignal: "SIGKILL" as const,
  };
  // Crop before scale: a narrow source must not allocate a huge intermediate.
  const crop = `crop=w='floor(min(iw,ih*${w}/${h})/2)*2':h='floor(min(ih,iw*${h}/${w})/2)*2'`;
  // Trim in source time too: resampling must not borrow a frame from a later shot.
  const filter = `setpts=PTS-STARTPTS,trim=end=${frames / 24},fps=24,${crop},scale=${w}:${h}:flags=lanczos,setsar=1`;
  await exec(
    "ffmpeg",
    [
      "-nostdin",
      "-n",
      "-xerror",
      "-threads",
      "2",
      ...decoder,
      "-map",
      "0:v:0",
      "-map_metadata",
      "-1",
      "-map_metadata:s:v",
      "-1",
      "-map_chapters",
      "-1",
      "-an",
      "-sn",
      "-dn",
      "-vf",
      filter,
      "-frames:v",
      String(frames),
      "-c:v",
      "libx264",
      "-threads",
      "2",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "veryfast",
      "-crf",
      "18",
      "-maxrate",
      "1600k",
      "-bufsize",
      "1600k",
      "-bsf:v",
      "filter_units=remove_types=6",
      "-fs",
      String(limit),
      "plate.mp4",
    ],
    opt,
  );
  const path = join(dir, "plate.mp4");
  if ((await stat(path)).size > limit) throw Error("oversize plate");
  const { stdout } = await exec(
    "ffprobe",
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-f",
      "mov",
      "-i",
      "plate.mp4",
      "-count_frames",
      "-show_entries",
      "stream=codec_name,width,height,nb_read_frames,avg_frame_rate",
      "-of",
      "json",
    ],
    opt,
  );
  const [v, ...rest] = JSON.parse(stdout).streams;
  if (
    !v ||
    rest.length ||
    v.codec_name !== "h264" ||
    v.width !== w ||
    v.height !== h ||
    v.avg_frame_rate !== "24/1" ||
    Number(v.nb_read_frames) !== frames
  )
    throw Error("incomplete plate");
  return readFile(path, { signal });
}
