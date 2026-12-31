import { createHash } from "node:crypto";
import type { z } from "zod";
import type { request } from "./contracts.js";

type Dailies = Extract<z.infer<typeof request>, { kind: "dailies" }>;

// No native file picker, user path, remote URL or other media input. Re-encoding
// strips metadata and trailing bytes. Fail before login on malformed input.
export async function inspectSheet(data: Dailies, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(240_000)]);
  signal.throwIfAborted();
  const raw = Buffer.from(data.sheet, "base64");
  if (raw.length > 524288 || raw.toString("base64") !== data.sheet ||
      raw.readUInt16BE(0) !== 0xffd8 || raw.readUInt16BE(raw.length - 2) !== 0xffd9) {
    throw Error("Invalid contact sheet");
  }
  const { default: sharp } = await import("sharp");
  const img = sharp(raw, { limitInputPixels: 1024 * 1024, failOn: "warning" });
  const meta = await img.metadata();
  if (meta.format !== "jpeg" || meta.width !== 1024 || meta.height !== 1024 || (meta.pages ?? 1) !== 1) {
    throw Error("Expected one 1024px square JPEG");
  }
  const pixels = await img.toColourspace("srgb").jpeg({ quality: 94 }).toBuffer();
  signal.throwIfAborted();
  const { callAstraProgram } = await import("../llm/modelCall.js");
  const r = await callAstraProgram(data.prompt, data.system, signal, data.level, pixels.toString("base64"));
  signal.throwIfAborted();
  if (r.authType !== "oauth" || !r.text || r.text.length > 64000) throw Error("Invalid visual review");
  const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  return { ...r, sheetSha256: hash(raw), sentSha256: hash(pixels) };
}
