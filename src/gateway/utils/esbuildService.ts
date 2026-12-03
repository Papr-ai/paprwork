/**
 * esbuild keeps one long-lived child process (esbuild / esbuild.exe) and reuses it
 * for every build. If that process dies (antivirus kills or quarantines it, sleep/wake,
 * memory pressure), esbuild keeps the dead handle and every later build fails with
 * "The service is no longer running: write EPIPE" until the gateway restarts.
 *
 * buildWithRestart() detects that, drops the dead service with esbuild.stop() (which
 * clears the cached handle), and retries once on a fresh process.
 */
import type * as Esbuild from "esbuild";

type EsbuildModule = Pick<typeof Esbuild, "build" | "stop">;

/** True when the esbuild child process is gone — not an app code error. */
export function isEsbuildServiceDeadError(error: unknown): boolean {
  const text =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  return /the service (is no longer running|was stopped)|\bEPIPE\b/i.test(text);
}

/** Shown when the builder still dies after one restart. */
export const ESBUILD_SERVICE_DEAD_MESSAGE =
  "Papr Work's app builder stopped unexpectedly. Restart Papr Work and try again. " +
  "If it keeps happening, check whether antivirus is blocking esbuild.exe " +
  "(Windows Security → Protection history) and allow the Papr Work install folder.";

export async function buildWithRestart<T extends Esbuild.BuildOptions>(
  esbuild: EsbuildModule,
  options: T,
): Promise<Esbuild.BuildResult<T>> {
  try {
    return await esbuild.build(options as Esbuild.SameShape<Esbuild.BuildOptions, T>);
  } catch (error) {
    if (!isEsbuildServiceDeadError(error)) throw error;
    console.warn("[esbuild] build service died — restarting and retrying once:", (error as Error)?.message);
    try {
      await esbuild.stop();
    } catch {
      // stop() on a dead service can throw; the cached handle is cleared either way.
    }
    try {
      return await esbuild.build(options as Esbuild.SameShape<Esbuild.BuildOptions, T>);
    } catch (retryError) {
      if (isEsbuildServiceDeadError(retryError)) {
        throw new Error(`${ESBUILD_SERVICE_DEAD_MESSAGE} (${(retryError as Error)?.message ?? retryError})`);
      }
      throw retryError;
    }
  }
}
