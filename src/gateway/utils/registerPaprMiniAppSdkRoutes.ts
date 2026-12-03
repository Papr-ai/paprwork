/**
 * Serve the shared mini-app SDK from resources (bundled on demand).
 */

import type { Express, Request, Response } from "express";
import { createHash } from "crypto";
import { existsSync, readFileSync, readdirSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  MINI_APP_SDK_MODULES,
  type MiniAppSdkFormat,
} from "../../resources/mini-app-sdk/sdk-manifest.js";
import { buildWithRestart } from "./esbuildService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * SDK sources must live OUTSIDE app.asar in packaged builds.
 *
 * esbuild bundles these files, and esbuild is a native binary running as a
 * separate process. The asar virtual filesystem is patched into Electron's
 * `fs` module only — a child process sees `app.asar` as a single opaque
 * file, so every bundle failed with:
 *
 *   Could not resolve ".../app.asar/dist/resources/mini-app-sdk/papr-job-events.ts"
 *
 * Mini-apps import `/__papr__/papr-job-events.ts`, so that 500 meant the app
 * bundle never evaluated and rendered blank — with an empty console, because
 * a failed module fetch logs nothing.
 *
 * `dist/resources/mini-app-sdk/**` is in electron-builder `asarUnpack`, so
 * prefer the unpacked copy whenever this file is loaded from inside an asar.
 * Do NOT probe with fs.existsSync to choose: Electron's patched `fs` reports
 * the in-asar path as readable, which is exactly the path esbuild cannot use.
 */
function resolveSdkDir(): string {
  const bundled = path.join(__dirname, "../../resources/mini-app-sdk");
  return bundled.includes(`app.asar${path.sep}`)
    ? bundled.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`)
    : bundled;
}

const SDK_DIR = resolveSdkDir();

function prebuiltBundlePath(sdkFileName: string): string {
  const base = sdkFileName.replace(/\.ts$/, ".js");
  return path.join(SDK_DIR, "bundled", base);
}

// Share one compilation between concurrent cold previews. Packaged builds use
// prebuilt bundles, avoiding an esbuild process on the HTML critical path.
const inlineBundles = new Map<string, Promise<string>>();
export function loadInlineMiniAppSdk(sdkFileName: string): Promise<string> {
  const cached = inlineBundles.get(sdkFileName);
  if (cached) return cached;
  const pending = (async () => {
    const prebuilt = prebuiltBundlePath(sdkFileName);
    let code: string;
    if (existsSync(prebuilt)) {
      code = readFileSync(prebuilt, "utf8");
    } else {
      const esbuild = await import("esbuild");
      const result = await buildWithRestart(esbuild, {
        entryPoints: [path.join(SDK_DIR, sdkFileName)],
        bundle: true,
        format: "iife",
        platform: "browser",
        target: "es2020",
        write: false,
      });
      code = result.outputFiles[0].text;
    }
    // Escape HTML end tags even when they appear inside JS string literals.
    return code
      .replace(/\n?\/\/# sourceMappingURL=data:[^\n]*/g, "")
      .replace(/<\/script/gi, "<\\/script");
  })();
  inlineBundles.set(sdkFileName, pending);
  pending.catch(() => inlineBundles.delete(sdkFileName));
  return pending;
}

/**
 * The SDK lives at fixed URLs (/__papr__/papr-sdk.ts, no version in the path), so it must never be
 * cached as immutable: after a deploy, visitors kept running the old SDK for up to a year (a
 * published app missed papr.onNotificationAction claims until a hard reload). Revalidate every
 * load instead; the content ETag makes an unchanged SDK a cheap 304.
 */
export const SDK_CACHE_CONTROL = "public, no-cache";

const etags = new Map<string, string>();
function sdkEtag(code: string): string {
  let tag = etags.get(code);
  if (!tag) {
    tag = `"${createHash("sha256").update(code).digest("base64url").slice(0, 27)}"`;
    if (etags.size > 200) etags.clear();
    etags.set(code, tag);
  }
  return tag;
}

function sendSdkJavaScript(req: Request, res: Response, code: string): void {
  const etag = sdkEtag(code);
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", SDK_CACHE_CONTROL);
  res.setHeader("ETag", etag);
  const seen = String(req.headers["if-none-match"] ?? "").split(",").map((t) => t.trim().replace(/^W\//, ""));
  if (seen.includes(etag)) {
    res.status(304).end();
    return;
  }
  res.send(code);
}

async function serveSdkFile(
  sdkFileName: string,
  req: Request,
  res: Response,
  format: MiniAppSdkFormat = "iife",
): Promise<void> {
  try {
    const prebuiltPath = prebuiltBundlePath(sdkFileName);
    if (existsSync(prebuiltPath)) {
      sendSdkJavaScript(req, res, readFileSync(prebuiltPath, "utf8"));
      return;
    }

    const filePath = path.join(SDK_DIR, sdkFileName);
    const esbuild = await import("esbuild");
    const result = await buildWithRestart(esbuild, {
      entryPoints: [filePath],
      bundle: true,
      format,
      platform: "browser",
      target: "es2020",
      write: false,
      sourcemap: "inline",
    });
    const code = result.outputFiles?.[0]?.text;
    if (!code) {
      res.status(500).send("SDK bundle failed");
      return;
    }
    sendSdkJavaScript(req, res, code);
  } catch (err) {
    res.status(500).send((err as Error).message);
  }
}

/**
 * Browsers that cached an SDK file under the old "immutable, 1 year" header never ask again, so a
 * header change can't reach them: only a new URL can. Published pages get an import map that sends
 * "/__papr__/…" imports to "/__papr__/v/<sdk hash>/…" (same files), so every SDK change is a new URL.
 */
let cachedVersion: string | null = null;
export function sdkVersion(): string {
  if (cachedVersion) return cachedVersion;
  const h = createHash("sha256");
  for (const dir of [SDK_DIR, path.join(SDK_DIR, "bundled")]) {
    let names: string[] = [];
    try { names = readdirSync(dir).filter((n) => /\.(ts|js)$/.test(n)).sort(); } catch { /* no bundled dir in dev */ }
    for (const n of names) {
      try { h.update(n).update(readFileSync(path.join(dir, n))); } catch { /* unreadable: skip */ }
    }
  }
  cachedVersion = h.digest("hex").slice(0, 12);
  return cachedVersion;
}

export const versionedSdkUrl = (route: string): string => route.replace(/^\/__papr__\//, `/__papr__/v/${sdkVersion()}/`);

/** Put the import map first in <head> (it must precede any module script). Skipped if the app has its own. */
export function injectSdkImportMap(html: string): string {
  if (/<script[^>]+type=["']importmap["']/i.test(html)) return html;
  const tag = `<script type="importmap">${JSON.stringify({ imports: { "/__papr__/": versionedSdkUrl("/__papr__/") } })}</script>`;
  const m = html.match(/<head[^>]*>/i);
  return m ? html.replace(m[0], `${m[0]}\n${tag}`) : `${tag}\n${html}`;
}

export function registerPaprMiniAppSdkRoutes(app: Express): void {
  // /__papr__/v/<anything>/file → /__papr__/file (old versions just get the current SDK).
  app.use((req, _res, next) => {
    const m = req.url.match(/^\/__papr__\/v\/[\w-]{1,40}\/(.+)$/);
    if (m) req.url = `/__papr__/${m[1]}`;
    next();
  });
  for (const module of MINI_APP_SDK_MODULES) {
    app.get(module.route, (req, res) =>
      serveSdkFile(module.file, req, res, module.format),
    );
  }
}
