import { afterAll, describe, expect, it } from "vitest";
import {
  runPythonHandlerViaWorker,
  shutdownBackendPythonWorker,
} from "./appBackendPythonWorker.js";

const sleepHandler = (sec: number, tag: string) =>
  `import time\ntime.sleep(${sec})\nprint("${tag}")\n`;

describe("appBackendPythonWorker concurrency", () => {
  afterAll(() => shutdownBackendPythonWorker());

  it("runs several actions at once instead of one at a time", async () => {
    process.env["CLOUD_APP_HOST_PYTHON_CONCURRENCY"] = "4";
    // Warm the worker so boot time is not measured.
    await runPythonHandlerViaWorker({
      handlerSource: 'print("warm")\n',
      dbHelperSource: "",
      env: {},
      timeoutMs: 10_000,
    });
    const started = Date.now();
    const results = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        runPythonHandlerViaWorker({
          handlerSource: sleepHandler(1, `r${i}`),
          dbHelperSource: "",
          env: {},
          timeoutMs: 10_000,
        }),
      ),
    );
    const elapsed = Date.now() - started;
    expect(results.map((r) => r.stdout.trim()).sort()).toEqual(["r0", "r1", "r2", "r3"]);
    // Serial would be ~4s; concurrent should be ~1s plus process start.
    expect(elapsed).toBeLessThan(3_000);
  }, 20_000);

  it("still times out a single slow action", async () => {
    await expect(
      runPythonHandlerViaWorker({
        handlerSource: sleepHandler(5, "slow"),
        dbHelperSource: "",
        env: {},
        timeoutMs: 1_000,
      }),
    ).rejects.toThrow(/timed out/);
  }, 20_000);
});
