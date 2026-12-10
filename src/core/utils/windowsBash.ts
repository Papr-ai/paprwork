/**
 * Which bash the agent's `bash` tool uses on Windows.
 *
 * The agent writes POSIX commands (ls, grep, sed, head, &&, $VAR). Through
 * cmd.exe ~31% of them failed on Windows vs ~5% on macOS (Amplitude, Nov 2026),
 * so on Windows we run them through Git Bash instead:
 *   1. PAPR_WIN_BASH env override (a bash/sh path, or "cmd" to opt out)
 *   2. Git Bash bundled with the installer (resources/git, MinGit)
 *   3. An installed Git for Windows
 *   4. cmd.exe (old behavior)
 * We never take bash.exe from PATH: on many machines that is WSL's launcher.
 */
import fs from "node:fs";
import path from "node:path";

export interface WindowsBash {
  /** sh.exe / bash.exe to spawn */
  shell: string;
  /** Directories to put first on PATH so ls/grep/git resolve to Git's copies */
  pathPrefix: string[];
  source: "override" | "bundled" | "installed";
}

type Env = Record<string, string | undefined>;

/** MinGit-style layout: usr/bin/sh.exe is bash; git lives in ucrt64|mingw64/bin. */
function fromGitRoot(root: string, source: WindowsBash["source"], exists: (p: string) => boolean): WindowsBash | null {
  const usrBin = path.win32.join(root, "usr", "bin");
  const shell = [path.win32.join(root, "bin", "bash.exe"), path.win32.join(usrBin, "bash.exe"), path.win32.join(usrBin, "sh.exe")].find(exists);
  if (!shell) return null;
  const pathPrefix = [usrBin, path.win32.join(root, "ucrt64", "bin"), path.win32.join(root, "mingw64", "bin"), path.win32.join(root, "cmd")].filter(exists);
  return { shell, pathPrefix, source };
}

export function resolveWindowsBash(
  env: Env = process.env,
  resourcesPath: string | undefined = (process as { resourcesPath?: string }).resourcesPath,
  exists: (p: string) => boolean = fs.existsSync,
): WindowsBash | null {
  const override = env.PAPR_WIN_BASH?.trim();
  if (override) {
    if (override.toLowerCase() === "cmd") return null;
    if (exists(override)) return { shell: override, pathPrefix: [path.win32.dirname(override)], source: "override" };
  }
  if (resourcesPath) {
    const bundled = fromGitRoot(path.win32.join(resourcesPath, "git"), "bundled", exists);
    if (bundled) return bundled;
  }
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432, env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs")]
    .filter((r): r is string => !!r)
    .map((r) => path.win32.join(r, "Git"));
  for (const root of roots) {
    const installed = fromGitRoot(root, "installed", exists);
    if (installed) return installed;
  }
  return null;
}

let cached: WindowsBash | null | undefined;

/** Resolved once per process (the bundle and Git installs don't move while running). */
export function getWindowsBash(): WindowsBash | null {
  if (process.platform !== "win32") return null;
  if (cached === undefined) cached = resolveWindowsBash();
  return cached;
}

/** Test hook. */
export function resetWindowsBashCache(): void {
  cached = undefined;
}

/** PATH value with Git's directories first. Windows env keys are case-insensitive; keep whichever spelling exists. */
export function withGitPath(base: Env, bash: WindowsBash): Record<string, string> {
  const key = Object.keys(base).find((k) => k.toUpperCase() === "PATH") ?? "Path";
  const current = base[key] ?? "";
  return { [key]: [...bash.pathPrefix, current].filter(Boolean).join(";") };
}

/**
 * Dirs that hold git.exe (cmd/, then mingw64|ucrt64/bin). Never usr/bin: that
 * would shadow Windows' own find/sort/timeout for every gateway spawn.
 */
export function gitExeDirs(bash: WindowsBash, exists: (p: string) => boolean = fs.existsSync): string[] {
  return bash.pathPrefix.filter((d) => !/[\\/]usr[\\/]bin$/i.test(d) && exists(path.win32.join(d, "git.exe")));
}

/**
 * PATH with Git's git.exe dirs APPENDED (a user's own git, if any, still wins).
 * The gateway runs `git` directly for cloud installs/sync; without this, Windows
 * users with no Git on PATH get `spawn git ENOENT` even though we ship MinGit.
 * Returns null when nothing needs to change.
 */
export function withGitAppended(base: Env, dirs: string[]): Record<string, string> | null {
  const key = Object.keys(base).find((k) => k.toUpperCase() === "PATH") ?? "Path";
  const current = base[key] ?? "";
  const have = new Set(current.split(";").map((p) => p.trim().replace(/[\\/]+$/, "").toLowerCase()));
  const add = dirs.filter((d) => !have.has(d.replace(/[\\/]+$/, "").toLowerCase()));
  if (add.length === 0) return null;
  return { [key]: [current, ...add].filter(Boolean).join(";") };
}

/** Call once at gateway startup. No-op off Windows or when no Git is found. */
export function ensureGitOnProcessPath(): string[] {
  const bash = getWindowsBash();
  if (!bash) return [];
  const dirs = gitExeDirs(bash);
  const next = withGitAppended(process.env, dirs);
  if (next) Object.assign(process.env, next);
  return dirs;
}
