import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { limits, type Native } from "./contracts.js";
const run = promisify(execFile);
// No model-chosen paths or arbitrary command strings. User selects a single local file.
const choose = `on run argv
set f to choose file with prompt (item 1 of argv) of type {item 2 of argv} without multiple selections allowed
return POSIX path of f
end run`;
const ask = `on run argv
set msg to read (POSIX file (item 1 of argv)) as «class utf8»
set resultBox to display dialog msg with title "Papr Work • OpenAI API charge" buttons {"Cancel", "Send and pay"} default button "Cancel" cancel button "Cancel" giving up after 120
if not (gave up of resultBox) and (button returned of resultBox = "Send and pay") then return "approved"
end run`;
function guard() {
  if (
    process.platform !== "darwin" ||
    process.env.GATEWAY_MODE === "cloud_agent"
  )
    throw new Error("desktop only");
}
export async function select(
  kind: "video" | "audio" | "image",
  signal: AbortSignal,
  plate?: import("./plate.js").Plate,
) {
  guard();
  const [suffix, limit] = (
    { video: ["mp4", 24], audio: ["wav", 2], image: ["png", 3] } as const
  )[kind];
  const { stdout } = await run(
    "/usr/bin/osascript",
    [
      "-e",
      choose,
      plate
        ? `Choose a local MP4 for this animation. Give the requesting local job the first ${Number((plate.frames / 24).toFixed(3))}s, center-cropped and silent. ${plate.mode === "guided" ? "Sharing frames with OpenAI requires separate approval." : "No frames sent to Astra for creation."}`
        : "Choose one local " +
          suffix +
          " for Astra review. Nothing is sent until you approve.",
      suffix,
    ],
    { timeout: 125000, signal },
  );
  const file = await open(
    stdout.replace(/\n$/, ""),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit * 1048576 || stat.size < 24)
      throw new Error("file limit");
    const bytes = Buffer.alloc(stat.size);
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length)
      throw new Error("short read");
    if (
      kind === "audio" &&
      !(
        bytes.toString("ascii", 0, 4) === "RIFF" &&
        bytes.toString("ascii", 8, 12) === "WAVE"
      )
    )
      throw new Error("WAV required");
    if (
      kind === "image" &&
      !bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    )
      throw new Error("PNG required");
    return bytes;
  } finally {
    await file.close();
  }
}
export async function approve(x: Native, signal: AbortSignal) {
  guard();
  const { turns, output } = limits(x);
  const msg = [
    "GPT-6.3 Astra • Your OpenAI Platform account (not ChatGPT or Papr credits).",
    `${x.level} · up to ${turns} request(s), each up to ${output} output tokens. Input and replay also cost money. No hard dollar cap.`,
    "Standard per 1M: $8 input / $40 output; above 272k input $16 / $60. A 2k input, 4k output call is about $0.18.",
    x.level === "persistent"
      ? "Persistent beta: provider background processing with temporary storage, 24h deadline. Papr stops waiting after 10 min and tries to cancel. Usage may continue if disconnected."
      : "",
    x.guidedPlate
      ? "Use background frames to direct this shot. Send requested frames from the trimmed silent copy to OpenAI. No original MP4 or audio. Samples can be sent again during replay."
      : x.video
        ? "Send requested frames and any requested sound from the selected clip, not the original MP4. Replays can resend samples."
        : "",
    x.audio ? "Send the entire selected WAV." : "",
    x.image ? "Send the entire selected PNG." : "",
    x.schema ? "Includes output schema and instructions." : "",
    "\nRequest preview:",
    x.prompt.slice(0, 550) + (x.prompt.length > 550 ? "…" : ""),
  ]
    .filter(Boolean)
    .join("\n");
  const dir = await mkdtemp(join(tmpdir(), "papr-approval-"));
  try {
    const path = join(dir, "details");
    await writeFile(path, msg, { mode: 0o600, flag: "wx" });
    const { stdout } = await run("/usr/bin/osascript", ["-e", ask, path], {
      timeout: 125000,
      signal,
    });
    if (stdout.trim() !== "approved") throw new Error("cancelled");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
