#!/usr/bin/env node
/**
 * Bundle Settings for apps.papr.ai (ui/web/settings/main.tsx → dist/resources/settings-web/settings.{js,css})
 * the signed-in shell rail (ui/web/shell/main.tsx → shell.{js,css}) and Chat (ui/web/chat/main.tsx → chat.{js,css}).
 * The cloud app host serves these at /settings/_/ (cloudAppDiscoverPage.ts). Run by the Dockerfile and build:gateway.
 *
 * The Settings components talk to the desktop gateway (ui/src/lib/gateway, ws://localhost) and to
 * http://localhost:18789. Here those modules are swapped for web versions that call /settings-api
 * with the visitor's session, so the components themselves are the desktop's, unchanged.
 */
import { build } from "esbuild";
import { readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = (f) => path.join(root, "ui/web/settings", f);
const SWAPS = [
  [/(^|\/)src\/lib\/gateway(\.ts)?$/, web("webGateway.ts")],
  // Matches "../utils/gatewayHttpBase" and "./gatewayHttpBase" (imports from inside ui/utils).
  [/(^|\/)gatewayHttpBase(\.[jt]s)?$/, web("webGatewayHttpBase.ts")],
  [/(^|\/)lib\/telemetry(\.ts)?$/, web("webTelemetry.ts")],
  [/(^|\/)lib\/workspaceSwitch(Reload|Streaming)(\.ts)?$/, web("webWorkspaceSwitch.ts")],
];
const webSwaps = {
  name: "web-swaps",
  setup(b) {
    b.onResolve({ filter: /gateway|telemetry|workspaceSwitch/ }, (args) => {
      if (args.importer.includes(`${path.sep}ui${path.sep}web${path.sep}`)) return undefined;
      const hit = SWAPS.find(([re]) => re.test(args.path));
      return hit ? { path: hit[1] } : undefined;
    });
  },
};
const common = {
  bundle: true, minify: true, format: "esm", target: "es2022", jsx: "automatic", legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false", "import.meta.env.PROD": "true" },
  loader: { ".svg": "text", ".png": "dataurl", ".woff2": "empty", ".woff": "empty", ".ttf": "empty" },
  // Desktop CSS points at /images/* (ui/public); the host serves those (copied below).
  external: ["/images/*"],
  logLevel: "warning",
  plugins: [webSwaps],
};
// Settings page, and the shell (the Papr Work left rail on every signed-in page, ui/web/shell).
await build({ ...common, entryPoints: [path.join(root, "ui/web/settings/main.tsx")], outfile: path.join(root, "dist/resources/settings-web/settings.js") });
// The rail rides on every signed-in page, Discover included: take only liquid-glass.css's design
// tokens (:root), not its global resets (* { margin: 0 }, transparent body) meant for the desktop window.
const tokensOnly = {
  name: "liquid-glass-tokens",
  setup(b) {
    b.onLoad({ filter: /liquid-glass\.css$/ }, (args) => {
      const css = readFileSync(args.path, "utf8");
      const cut = css.indexOf("/* Reusable liquid glass primitives");
      return { contents: cut > 0 ? css.slice(0, cut) : css, loader: "css" };
    });
  },
};
await build({ ...common, plugins: [webSwaps, tokensOnly], entryPoints: [path.join(root, "ui/web/shell/main.tsx")], outfile: path.join(root, "dist/resources/settings-web/shell.js") });
// Chat (/chat): its own bundle. Pen runs in memory (agent-runs); the page follows the run.
await build({ ...common, entryPoints: [path.join(root, "ui/web/chat/main.tsx")], outfile: path.join(root, "dist/resources/settings-web/chat.js") });
// The desktop's /images used by the chat CSS (Apps home drops), served at /images/* by the host.
const { mkdirSync, copyFileSync, readdirSync } = await import("fs");
const imgOut = path.join(root, "dist/resources/settings-web/images");
mkdirSync(imgOut, { recursive: true });
for (const f of readdirSync(path.join(root, "ui/public/images"))) if (/\.(png|svg|jpe?g|webp)$/.test(f)) copyFileSync(path.join(root, "ui/public/images", f), path.join(imgOut, f));
// A localhost call on a website makes Chrome ask visitors for "access other apps and services on
// this device" (Local Network Access). Fail the build instead of shipping one.
for (const f of ["settings.js", "shell.js", "chat.js"]) {
  const out = readFileSync(path.join(root, "dist/resources/settings-web", f), "utf8");
  const local = out.match(/.{0,80}(localhost|127\.0\.0\.1):\d+.{0,40}/);
  if (local) throw new Error(`[settings-web] ${f} calls the desktop gateway: ${local[0]}`);
}
console.log("[settings-web] built dist/resources/settings-web/{settings,shell,chat}.{js,css}");
