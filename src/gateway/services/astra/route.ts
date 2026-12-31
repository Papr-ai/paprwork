import type { Express } from "express";
import { isLoopbackRequest } from "../../utils/isLoopbackRequest.js";
import { request } from "./contracts.js";
import { select } from "./consent.js";
import { openClip } from "./localMedia.js";
import type { Plate } from "./plate.js";
import { native } from "./session.js";
let picking = false;
async function pickBackground(spec: Plate, signal: AbortSignal) {
  if (picking) throw Error("busy");
  picking = true;
  try {
    const bytes = await select("video", signal, spec);
    const clip = await openClip(bytes, signal);
    try {
      return await clip.plate(spec);
    } finally {
      await clip.close();
    }
  } finally {
    picking = false;
  }
}

export function registerAstraStudio(app: Express) {
  app.post("/api/llm/astra-studio", async (req, res) => {
    if (
      !isLoopbackRequest(req) ||
      req.get("origin") ||
      req.get("sec-fetch-site") ||
      req.get("x-papr-program") !== "2" ||
      !req.is("application/json") ||
      process.env.GATEWAY_MODE === "cloud_agent"
    ) {
      res.sendStatus(403);
      return;
    }
    res.set("Cache-Control", "no-store");
    let parsed;
    try {
      parsed = request.parse(req.body);
    } catch {
      res.sendStatus(400);
      return;
    }
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    try {
      const { prompt, level } = parsed;
      if (parsed.kind === "dailies") {
        const { inspectSheet } = await import("./dailies.js");
        const reply = await inspectSheet(parsed, abort.signal);
        res.json({ ...reply, protocol: 2, level });
        return;
      }
      const spec = parsed.kind === "scene" ? parsed.plate : undefined;
      // Pick, validate, trim and discard the source before any model/auth work.
      const background = spec
        ? await pickBackground(spec, abort.signal)
        : undefined;
      abort.signal.throwIfAborted();
      const localOutput = background
        ? { plate: background.toString("base64") }
        : {};

      if (parsed.kind === "scene" && parsed.route === "sign-in") {
        if (level === "persistent") {
          res.sendStatus(400);
          return;
        }
        const { callAstraProgram } = await import("../llm/modelCall.js");
        const signal = AbortSignal.any([
          abort.signal,
          AbortSignal.timeout(240000),
        ]);
        const r = await callAstraProgram(prompt, parsed.system, signal, level);
        if (!r.text || r.text.length > 64000) throw new Error("scene size");
        res.json({ ...r, protocol: 2, level, ...localOutput });
        return;
      }
      const x =
        parsed.kind === "review"
          ? { prompt, level, video: Buffer.from(parsed.clip, "base64") }
          : {
              prompt,
              level,
              schema: parsed.schema,
              ...(spec?.mode === "guided"
                ? { video: background, guidedPlate: true }
                : {}),
              system: parsed.kind === "scene" ? parsed.system : undefined,
            };
      const result = await native(
        x,
        abort.signal,
        parsed.kind === "review" && parsed.soundtrack ? "audio" : undefined,
      );
      res.json({ ...result, ...localOutput });
    } catch (err) {
      const missing = (err as Error).message === "need-platform-key";
      if (!res.headersSent)
        res.status(missing ? 401 : 502).json({
          error: missing
            ? "OpenAI Platform key required"
            : "Astra stopped or cancelled; no fallback.",
        });
    }
  });
}
