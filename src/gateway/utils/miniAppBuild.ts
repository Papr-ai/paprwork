import path from "path";
import { promises as fs } from "fs";
import { buildWithRestart, ESBUILD_SERVICE_DEAD_MESSAGE, isEsbuildServiceDeadError } from "./esbuildService.js";

export interface MiniAppBuildError {
  file: string;
  line?: number;
  column?: number;
  message: string;
  severity: "error" | "warning";
}

/** dist/ build failed — publish stops instead of shipping an unbundled app. */
export class MiniAppDistBuildError extends Error {
  constructor(
    readonly appId: string,
    readonly errors: MiniAppBuildError[],
  ) {
    const first = errors
      .filter((e) => e.severity === "error")
      .slice(0, 3)
      .map((e) => `${e.file}${e.line ? `:${e.line}` : ""} ${e.message}`)
      .join("; ");
    // The builder process died (antivirus, sleep/wake) — not the app's code. Say so
    // instead of "fix and publish again", which sends users hunting for a bug in app.ts.
    const builderDied = errors.some((e) => isEsbuildServiceDeadError(e.message));
    super(
      builderDied
        ? `Couldn't publish: ${ESBUILD_SERVICE_DEAD_MESSAGE}`
        : `Build failed for app ${appId} — fix and publish again: ${first || "unknown esbuild error"}`,
    );
    this.name = "MiniAppDistBuildError";
  }
}

export interface MiniAppBuildResult {
  success: boolean;
  errors: MiniAppBuildError[];
  outputFiles: string[];
  /** True when app uses legacy multi-script pattern (no ES module entry). */
  legacy: boolean;
}

/** esbuild plugin: /__papr__/ SDK imports are runtime-served, never bundled. */
export function createPaprSdkExternalPlugin(): import("esbuild").Plugin {
  return {
    name: "papr-sdk-external",
    setup(build) {
      build.onResolve({ filter: /^\/__papr__\// }, (args) => ({
        path: args.path,
        external: true,
      }));
    },
  };
}

/** Clarify /__papr__/ resolve failures — valid import, platform must externalize it. */
export function formatMiniAppBuildErrorMessage(raw: string): string {
  const trimmed = raw.trim();
  if (
    /\/__papr__\//.test(trimmed) &&
    (/could not resolve/i.test(trimmed) || /can't resolve/i.test(trimmed))
  ) {
    return (
      `${trimmed}\n\n` +
      `This /__papr__/ import is correct — the Papr mini-app bundler must mark it external ` +
      `(served at runtime by gateway/cloud host, not bundled into dist/app.js). ` +
      `Do NOT add local shim files or copy papr-job-events.ts into the app. ` +
      `If you see this after a Paprwork upgrade, restart the gateway (npm start).`
    );
  }
  return trimmed;
}

/**
 * Find the TypeScript entry (app.ts / main.ts). Any TS entry is bundled, imports or
 * not: a no-import app.ts used to skip dist/ and was transpiled per request instead,
 * so it missed the immutable dist/ cache and took a different path than every other
 * app. Legacy apps (plain multi-<script> .js) have no TS entry and stay unbundled.
 */
async function detectBundledApp(appDir: string): Promise<string | null> {
  const candidates = ["app.ts", "app.tsx", "main.ts", "main.tsx"];
  for (const candidate of candidates) {
    try {
      await fs.access(path.join(appDir, candidate));
      return candidate;
    } catch {
      // File doesn't exist
    }
  }
  return null;
}

/**
 * Build a mini-app using esbuild.build() — resolves the full import graph
 * including CSS imports. Produces dist/app.js + dist/app.css.
 *
 * Returns structured build errors that replace regex-based CSS validation.
 * Missing CSS file → real error. CSS syntax error → real error.
 */
export async function buildMiniApp(appDir: string): Promise<MiniAppBuildResult> {
  const entryFile = await detectBundledApp(appDir);

  if (!entryFile) {
    return { success: true, errors: [], outputFiles: [], legacy: true };
  }

  const entryPoint = path.join(appDir, entryFile);
  const outdir = path.join(appDir, "dist");
  const stagingDir = path.join(appDir, ".dist-staging");

  await fs.mkdir(outdir, { recursive: true });
  await fs.rm(stagingDir, { recursive: true, force: true });
  await fs.mkdir(stagingDir, { recursive: true });

  try {
    const esbuild = await import("esbuild");
    const result = await buildWithRestart(esbuild, {
      entryPoints: [entryPoint],
      bundle: true,
      // Path comments and the inline sourcemap are written relative to the working
      // directory. Pin it to the app so desktop (~/Papr/...) and cloud sandbox
      // (/tmp/papr-cloud-run/...) emit identical bytes for identical source.
      absWorkingDir: appDir,
      outdir: stagingDir,
      entryNames: "app",
      format: "esm",
      platform: "browser",
      target: "es2020",
      sourcemap: "inline",
      metafile: true,
      logLevel: "silent",
      loader: {
        ".ts": "ts",
        ".tsx": "tsx",
        ".css": "css",
      },
      plugins: [createPaprSdkExternalPlugin()],
      // Emit CSS as a separate file (not inlined into JS)
      // esbuild automatically extracts `import './foo.css'` into dist/app.css
    });

    // metafile output paths are relative to absWorkingDir (the app), not process.cwd().
    const stagedOutputs = Object.keys(result.metafile?.outputs ?? {}).map((p) => path.resolve(appDir, p));
    for (const stagedPath of stagedOutputs) {
      const rel = path.relative(stagingDir, stagedPath);
      const dest = path.join(outdir, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(stagedPath, dest);
    }
    const outputFiles = stagedOutputs.map((p) => path.join(outdir, path.relative(stagingDir, p)));

    const warnings: MiniAppBuildError[] = result.warnings.map((w) =>
      formatEsbuildMessage(w, appDir, "warning"),
    );

    return { success: true, errors: warnings, outputFiles, legacy: false };
  } catch (buildError: unknown) {
    const errors: MiniAppBuildError[] = [];

    if (
      buildError !== null &&
      typeof buildError === "object" &&
      "errors" in buildError &&
      Array.isArray((buildError as { errors: unknown[] }).errors)
    ) {
      const esbuildErrors = (buildError as { errors: Array<{ text: string; location?: { file?: string; line?: number; column?: number } }> }).errors;
      for (const e of esbuildErrors) {
        errors.push(formatEsbuildMessage(e, appDir, "error"));
      }
    } else {
      const { formatEsbuildErrorMessage } = await import(
        "../utils/miniAppTranspile.js"
      );
      errors.push({
        file: entryFile,
        message: formatMiniAppBuildErrorMessage(
          formatEsbuildErrorMessage(
            buildError instanceof Error
              ? buildError.message
              : String(buildError),
          ),
        ),
        severity: "error",
      });
    }

    if (
      buildError !== null &&
      typeof buildError === "object" &&
      "warnings" in buildError &&
      Array.isArray((buildError as { warnings: unknown[] }).warnings)
    ) {
      const esbuildWarnings = (buildError as { warnings: Array<{ text: string; location?: { file?: string; line?: number; column?: number } }> }).warnings;
      for (const w of esbuildWarnings) {
        errors.push(formatEsbuildMessage(w, appDir, "warning"));
      }
    }

    return { success: false, errors, outputFiles: [], legacy: false };
  } finally {
    // Always clear staging. Previously this ran only on the success path, so a
    // failed build left .dist-staging/ behind in the app directory, where it is
    // picked up by source-file scans and app sync.
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

function formatEsbuildMessage(
  msg: { text: string; location?: { file?: string; line?: number; column?: number } | null },
  appDir: string,
  severity: "error" | "warning",
): MiniAppBuildError {
  const file = msg.location?.file
    ? path.relative(appDir, msg.location.file)
    : "build";
  return {
    file,
    line: msg.location?.line,
    column: msg.location?.column,
    message: formatMiniAppBuildErrorMessage(msg.text),
    severity,
  };
}

/**
 * Check whether a built dist/ is stale relative to source files.
 * Returns true if a rebuild is needed.
 */
export async function isBuildStale(appDir: string): Promise<boolean> {
  const distJs = path.join(appDir, "dist", "app.js");
  let distMtime: number;
  try {
    const stat = await fs.stat(distJs);
    distMtime = stat.mtimeMs;
  } catch {
    return true; // No dist output yet
  }

  const sourceFiles = await collectSourceFiles(appDir);
  for (const file of sourceFiles) {
    try {
      const stat = await fs.stat(file);
      if (stat.mtimeMs > distMtime) return true;
    } catch {
      // File removed — stale
      return true;
    }
  }
  return false;
}

export interface BundledEntryRewriteOptions {
  /** When true, inject `<link href="dist/app.css">` if not already present. */
  hasDistCss?: boolean;
}

/**
 * Rewrite index.html entry scripts (app.ts / main.ts) to use dist/app.js.
 * Large bundled apps otherwise fetch 50+ transpiled modules per reload; any
 * iframe abort mid-load leaves the static shell visible with empty data.
 */
export function rewriteHtmlForBundledDist(
  html: string,
  options: BundledEntryRewriteOptions = {},
): string {
  let result = html;

  result = result.replace(
    /<script([^>]*)\stype=["']module["']([^>]*)>\s*import\s+['"]\.\/(app|main)(?:\.tsx?)['"]\s*;?\s*<\/script>/gi,
    '<script type="module" src="dist/app.js"></script>',
  );

  result = result.replace(
    /<script([^>]*)\ssrc=["']\.\/(app|main)(?:\.tsx?)["']([^>]*)>/gi,
    '<script$1 src="dist/app.js"$3>',
  );
  result = result.replace(
    /<script([^>]*)\ssrc=["'](app|main)(?:\.tsx?)["']([^>]*)>/gi,
    '<script$1 src="dist/app.js"$3>',
  );
  // Agents often write <script src="app.js"> (the transpiled name of app.ts).
  // There is no app.js on disk or in the repo — only the dist bundle — so point it there.
  // dist/app.js is an ES module, so a classic tag must become type="module".
  result = result.replace(
    /<script([^>]*)\ssrc=["'](?:\.\/)?(?:app|main)\.(?:js|jsx|mjs)["']([^>]*)>/gi,
    (_m, before: string, after: string) => {
      const attrs = `${before}${after}`;
      const typeAttr = /\stype=["']module["']/i.test(attrs) ? "" : ' type="module"';
      return `<script${before}${typeAttr} src="dist/app.js"${after}>`;
    },
  );

  if (!/rel=["']modulepreload["'][^>]*dist\/app\.js/i.test(result)) {
    result = result.replace(
      /<\/head>/i,
      '  <link rel="modulepreload" href="dist/app.js">\n</head>',
    );
  }

  if (options.hasDistCss && !/dist\/app\.css/i.test(result)) {
    result = result.replace(
      /<\/head>/i,
      '  <link rel="stylesheet" href="dist/app.css">\n</head>',
    );
  }

  return result;
}

/** Append ?v= on legacy app.ts / main.ts entry scripts (no dist/ bundle). */
export function appendLegacyTypeScriptCacheBusters(
  html: string,
  version: string,
): string {
  return html.replace(
    /((?:src)=["'])((?:\.\/)?(?:app|main)(?:\.tsx?))(\?[^"']*)?(["'])/gi,
    `$1$2?v=${version}$4`,
  );
}

/**
 * Append ?v={revision} to every same-origin static asset the page links
 * (style.css, components.css, pages/x.js, assets/logo.svg …). Only dist/app.*
 * and app.ts were versioned before, so an app loading plain stylesheets kept
 * serving the old CSS for up to an hour after a publish. Absolute URLs, data:
 * URIs and links that already carry a query string are left alone.
 */
export function appendStaticAssetCacheBusters(
  html: string,
  revision: string,
  /**
   * Per-file version (the file's git blob id) when the host knows the commit's
   * file list. A CSS-only publish then changes only that CSS link, and the link
   * changes whenever the file does — even if the app revision didn't move.
   */
  fileVersion?: (relativePath: string) => string | undefined,
): string {
  const fallback = encodeURIComponent(revision);
  return html.replace(
    /((?:src|href)=["'])((?!https?:|\/\/|data:|blob:|#|\/)[^"'?#]+\.(?:css|m?js|tsx?|svg|png|jpe?g|webp|gif|ico|woff2?|json))(["'])/gi,
    (_m, open: string, url: string, close: string) => {
      const own = fileVersion?.(url.replace(/^\.\//, ""));
      return `${open}${url}?v=${own ? encodeURIComponent(own) : fallback}${close}`;
    },
  );
}

/** Append ?v= content hashes so browsers fetch new bundles after sync. */
export function appendDistAssetCacheBusters(
  html: string,
  versions: { appJs?: string; appCss?: string },
): string {
  let result = html;
  if (versions.appJs) {
    result = result.replace(
      /((?:src|href)=["'])(dist\/app\.js)(\?[^"']*)?(["'])/gi,
      `$1$2?v=${versions.appJs}$4`,
    );
  }
  if (versions.appCss) {
    result = result.replace(
      /((?:src|href)=["'])(dist\/app\.css)(\?[^"']*)?(["'])/gi,
      `$1$2?v=${versions.appCss}$4`,
    );
  }
  return result;
}

/** When dist/app.js exists on disk, prefer the bundled entry in index.html. */
export async function preferBundledEntryInHtml(
  html: string,
  appDir: string,
): Promise<string> {
  const distJs = path.join(appDir, "dist", "app.js");
  try {
    await fs.access(distJs);
  } catch {
    return html;
  }

  let hasDistCss = false;
  try {
    await fs.access(path.join(appDir, "dist", "app.css"));
    hasDistCss = true;
  } catch {
    // No extracted CSS bundle
  }

  return rewriteHtmlForBundledDist(html, { hasDistCss });
}

async function collectSourceFiles(
  dir: string,
  files: string[] = [],
): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "dist" || entry.name === ".dist-staging" || entry.name === ".versions" || entry.name.startsWith(".")) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectSourceFiles(fullPath, files);
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if ([".ts", ".tsx", ".css", ".js", ".jsx"].includes(ext)) {
        files.push(fullPath);
      }
    }
  }
  return files;
}
