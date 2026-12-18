#!/usr/bin/env node
/**
 * Bundle Settings for apps.papr.ai (ui/web/settings/main.tsx → dist/resources/settings-web/settings.{js,css}).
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
  [/(^|\/)gatewayHttpBase(\.ts)?$/, web("webGatewayHttpBase.ts")],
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
await build({
  entryPoints: [path.join(root, "ui/web/settings/main.tsx")],
  outfile: path.join(root, "dist/resources/settings-web/settings.js"),
  bundle: true, minify: true, format: "esm", target: "es2022", jsx: "automatic", legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false", "import.meta.env.PROD": "true" },
  loader: { ".svg": "text", ".png": "dataurl" },
  logLevel: "warning",
  plugins: [webSwaps],
});
// A localhost call on a website makes Chrome ask visitors for "access other apps and services on
// this device" (Local Network Access). Fail the build instead of shipping one.
const out = readFileSync(path.join(root, "dist/resources/settings-web/settings.js"), "utf8");
const local = out.match(/.{0,80}(localhost|127\.0\.0\.1):\d+.{0,40}/);
if (local) throw new Error(`[settings-web] bundle calls the desktop gateway: ${local[0]}`);
console.log("[settings-web] built dist/resources/settings-web/settings.{js,css}");
