// Windows only. Checks the agent's bash tool against an INSTALLED Papr Work:
// it must use the Git Bash bundled in <install>/resources/git (any installed Git
// is hidden), and the commands the agent uses while building an app must work.
// Usage: node scripts/ci/win-installed-e2e.mjs "<install dir>"   (needs `npm run build` first)
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

const installDir = process.argv[2];
if (!installDir) throw new Error("usage: win-installed-e2e.mjs <install dir>");
process.resourcesPath = path.join(installDir, "resources");
for (const k of ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA"]) process.env[k] = "C:\\nope";
process.env.PATH = "C:\\Windows\\System32;C:\\Windows;" + path.dirname(process.execPath);
process.env.PAPR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "papr home "));

const imp = (p) => import(pathToFileURL(path.resolve("dist", p)).href);
const { executeBashCommand } = await imp("core/tools/bash.js");
const { currentShellName } = await imp("core/telemetry/toolCallTelemetry.js");
const shell = currentShellName();
console.log("agent shell:", shell);
if (shell !== "git-bash") throw new Error(`agent shell is ${shell}, expected git-bash (bundled Git Bash not found)`);

const w = fs.mkdtempSync(path.join(os.tmpdir(), "Jane Doe app "));
const esbuild = path.resolve("node_modules/.bin/esbuild.cmd").replace(/\\/g, "/");
const cases = [
  ["heredoc write + cat/head", `mkdir -p "${w}/src" && cat > "${w}/src/app.ts" <<'TS'\nexport const hi = (n: string) => \`hi \${n}\`;\nTS\ncat "${w}/src/app.ts" | head -1`, /export const hi/],
  ["ls + grep -rn", `cd "${w}" && ls src && grep -rn "hi" src | head -1`, /app\.ts/],
  ["find | xargs wc", `cd "${w}" && find . -name '*.ts' | xargs wc -l | tail -1`, /\d+/],
  ["sed -i edit", `cd "${w}" && sed -i 's/hi /hello /' src/app.ts && grep -c hello src/app.ts`, /^1$/],
  ["backslash Windows path", `ls "${w.replace(/\//g, "\\")}\\src"`, /app\.ts/],
  ["$VAR + arithmetic", `export APP=demo; echo "$APP-$((2*21))"`, /demo-42/],
  ["node", `node -e "console.log(process.platform)"`, /win32/],
  ["esbuild bundle (app preview)", `cd "${w}" && "${esbuild}" src/app.ts --bundle --format=esm --log-level=error | grep -c hello`, /^[1-9]/],
  ["git init/commit", `cd "${w}" && git init -q && git -c user.email=a@b -c user.name=t add -A && git -c user.email=a@b -c user.name=t commit -qm init && git log --oneline | wc -l`, /^\s*1$/],
  ["curl", `curl --version | head -1`, /curl/],
  ["Windows exe from bash", `where.exe cmd`, /cmd\.exe/i],
  ["|| && 2>&1 chains", `false || (ls /nonexistent 2>&1 | head -1; echo chained)`, /chained/],
];
let fail = 0;
for (const [name, command, want] of cases) {
  const r = await executeBashCommand({ command, cwd: w, timeout: 60000, env: {} });
  const out = ((r.data?.stdout ?? "") + (r.success ? "" : `\nERR ${r.error ?? ""} ${r.data?.stderr ?? ""}`)).replace(/\r/g, "").trim();
  const ok = r.success && want.test(out);
  if (!ok) fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${JSON.stringify(out.slice(-160))}`);
}
console.log(`\n${cases.length - fail}/${cases.length} passed`);
if (fail) process.exit(1);
