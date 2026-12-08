import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import { resolveWindowsBash, resetWindowsBashCache, withGitPath } from "../../src/core/utils/windowsBash.js";
import { getAgentShellCommand } from "../../src/core/utils/platform.js";
import { execShellCommand } from "../../src/core/utils/shellExec.js";

const J = path.win32.join;
const has = (...files: string[]) => (p: string) => files.includes(p);

describe("resolveWindowsBash", () => {
  const res = "C:\\Program Files\\Papr Work\\resources";
  const bundledSh = J(res, "git", "usr", "bin", "sh.exe");

  it("prefers the Git Bash bundled with the installer", () => {
    const b = resolveWindowsBash({ ProgramFiles: "C:\\Program Files" }, res, has(bundledSh, J(res, "git", "usr", "bin"), J(res, "git", "ucrt64", "bin")));
    expect(b?.source).toBe("bundled");
    expect(b?.shell).toBe(bundledSh);
    expect(b?.pathPrefix).toEqual([J(res, "git", "usr", "bin"), J(res, "git", "ucrt64", "bin")]);
  });

  it("falls back to an installed Git for Windows", () => {
    const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
    const b = resolveWindowsBash({ ProgramFiles: "C:\\Program Files" }, res, has(bash));
    expect(b).toMatchObject({ shell: bash, source: "installed" });
  });

  it("finds a per-user Git install", () => {
    const bash = "C:\\Users\\Jane Doe\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
    const b = resolveWindowsBash({ LOCALAPPDATA: "C:\\Users\\Jane Doe\\AppData\\Local" }, undefined, has(bash));
    expect(b?.shell).toBe(bash);
  });

  it("returns null (cmd.exe) when there is no Git, and honors PAPR_WIN_BASH=cmd", () => {
    expect(resolveWindowsBash({ ProgramFiles: "C:\\Program Files" }, res, has())).toBeNull();
    expect(resolveWindowsBash({ PAPR_WIN_BASH: "cmd" }, res, has(bundledSh))).toBeNull();
  });

  it("uses an explicit PAPR_WIN_BASH path", () => {
    const b = resolveWindowsBash({ PAPR_WIN_BASH: "D:\\msys64\\usr\\bin\\bash.exe" }, res, has("D:\\msys64\\usr\\bin\\bash.exe", bundledSh));
    expect(b?.source).toBe("override");
  });
});

describe("withGitPath", () => {
  it("prepends Git dirs and keeps Windows' Path spelling", () => {
    const out = withGitPath({ Path: "C:\\Windows\\system32" }, { shell: "x", pathPrefix: ["C:\\g\\usr\\bin"], source: "bundled" });
    expect(out).toEqual({ Path: "C:\\g\\usr\\bin;C:\\Windows\\system32" });
  });
});

describe("getAgentShellCommand", () => {
  afterEach(() => resetWindowsBashCache());

  it.skipIf(process.platform === "win32")("is unchanged off Windows (macOS only adds Homebrew to PATH)", () => {
    const sh = getAgentShellCommand("echo hi");
    expect(sh.args).toEqual(["-c", "echo hi"]);
    const env = { PATH: "/usr/bin", HOME: "/h" };
    const out = sh.env(env);
    if (process.platform === "darwin") {
      // Homebrew dirs (when installed) go before /usr/bin; nothing else changes.
      expect(out.HOME).toBe("/h");
      expect(out.PATH?.split(":").at(-1)).toBe("/usr/bin");
    } else {
      expect(out).toBe(env);
    }
  });

  // Runs on the Windows CI runner (Git for Windows is preinstalled there).
  it.runIf(process.platform === "win32")("runs POSIX commands through Git Bash on Windows", async () => {
    const sh = getAgentShellCommand("true");
    expect(sh.name).toBe("git-bash");
    const { stdout } = await execShellCommand("echo hi | tr a-z A-Z && ls / | head -1 >/dev/null && echo $((1+2))", { agentShell: true });
    expect(stdout.trim().split(/\r?\n/)).toEqual(["HI", "3"]);
  });
});
