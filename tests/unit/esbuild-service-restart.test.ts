import { describe, expect, it, vi } from "vitest";
import {
  buildWithRestart,
  ESBUILD_SERVICE_DEAD_MESSAGE,
  isEsbuildServiceDeadError,
} from "../../src/gateway/utils/esbuildService.js";
import { MiniAppDistBuildError } from "../../src/gateway/utils/miniAppBuild.js";

const dead = () => new Error("The service is no longer running: write EPIPE");

describe("buildWithRestart", () => {
  it("restarts the esbuild service once when it has died, then succeeds", async () => {
    const ok = { errors: [], warnings: [] };
    const esbuild = {
      build: vi.fn().mockRejectedValueOnce(dead()).mockResolvedValueOnce(ok),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    await expect(buildWithRestart(esbuild as never, { entryPoints: ["a.ts"] })).resolves.toBe(ok);
    expect(esbuild.stop).toHaveBeenCalledTimes(1);
    expect(esbuild.build).toHaveBeenCalledTimes(2);
  });

  it("tells the user to restart and check antivirus when the retry also dies", async () => {
    const esbuild = { build: vi.fn().mockRejectedValue(dead()), stop: vi.fn().mockRejectedValue(dead()) };
    await expect(buildWithRestart(esbuild as never, {})).rejects.toThrow(/Restart Papr Work.*antivirus/s);
    expect(esbuild.build).toHaveBeenCalledTimes(2);
  });

  it("does not retry real code errors", async () => {
    const codeErr = Object.assign(new Error("Build failed with 1 error"), { errors: [{ text: "Expected ;" }] });
    const esbuild = { build: vi.fn().mockRejectedValue(codeErr), stop: vi.fn() };
    await expect(buildWithRestart(esbuild as never, {})).rejects.toBe(codeErr);
    expect(esbuild.stop).not.toHaveBeenCalled();
    expect(esbuild.build).toHaveBeenCalledTimes(1);
  });

  it("recovers from a real killed esbuild process", async () => {
    const esbuild = await import("esbuild");
    await esbuild.stop();
    const opts = { stdin: { contents: "export const x: number = 1", loader: "ts" as const }, write: false };
    await esbuild.build(opts);
    // Simulate antivirus killing esbuild.exe: find the child and kill it.
    const { execSync } = await import("node:child_process");
    if (process.platform !== "win32") {
      try { execSync(`pkill -9 -P ${process.pid} esbuild`); } catch { /* none */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    const out = await buildWithRestart(esbuild, opts);
    expect(out.outputFiles?.[0]?.text).toContain("x = 1");
    await esbuild.stop();
  });
});

describe("publish error message", () => {
  it("does not blame app code when the builder died", () => {
    const err = new MiniAppDistBuildError("app-1", [
      { file: "app.ts", message: `${ESBUILD_SERVICE_DEAD_MESSAGE} (The service is no longer running: write EPIPE)`, severity: "error" },
    ]);
    expect(err.message).not.toMatch(/fix and publish again/);
    expect(err.message).toMatch(/Restart Papr Work/);
    expect(isEsbuildServiceDeadError("The service was stopped: write EPIPE")).toBe(true);
    expect(isEsbuildServiceDeadError("Expected ; but found }")).toBe(false);
  });
});
