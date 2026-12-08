/**
 * macOS: put Homebrew's tool folders ahead of Apple's system folders on PATH for
 * commands the agent and local jobs run.
 *
 * The packaged app is launched by Finder/launchd with PATH=/usr/bin:/bin:/usr/sbin:/sbin,
 * so a bare `curl` or `python3` resolves to Apple's copies. Those link LibreSSL, which
 * can't negotiate post-quantum key exchange (X25519MLKEM768), and /usr/bin/python3 is 3.9.
 * Homebrew's curl/python link OpenSSL 3.5+, which offers it by default.
 *
 * Entries already ahead of the system folders (a job's .venv, nvm's node, ~/.local/bin)
 * stay first: Homebrew goes in just before the first system folder. Only folders that
 * exist are added. Keg-only curl (`brew install curl`) is listed first so it wins over
 * /usr/bin/curl. Opt out with PAPR_NO_HOMEBREW_PATH=1.
 */
import { existsSync } from "node:fs";

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

export const HOMEBREW_TOOL_DIRS = [
  "/opt/homebrew/opt/curl/bin",
  "/usr/local/opt/curl/bin",
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
];

const SYSTEM_DIRS = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);

function isSystemDir(dir: string): boolean {
  return SYSTEM_DIRS.has(dir) || dir.startsWith("/System/Cryptexes/");
}

/** Returns PATH with Homebrew dirs inserted before the first system dir. */
export function preferHomebrewPath(
  current: string,
  exists: (dir: string) => boolean = existsSync,
): string {
  const brew = HOMEBREW_TOOL_DIRS.filter(exists);
  if (brew.length === 0) return current;
  const rest = current.split(":").filter((d) => d && !brew.includes(d));
  const at = rest.findIndex(isSystemDir);
  const idx = at === -1 ? rest.length : at;
  return [...rest.slice(0, idx), ...brew, ...rest.slice(idx)].join(":");
}

/** Env with the Homebrew-preferring PATH on macOS; unchanged elsewhere. */
export function withHomebrewPath<T extends Env>(
  env: T,
  platform: NodeJS.Platform = process.platform,
  exists?: (dir: string) => boolean,
): T {
  if (platform !== "darwin" || process.env.PAPR_NO_HOMEBREW_PATH === "1") return env;
  return { ...env, PATH: preferHomebrewPath(env.PATH ?? "", exists) };
}
