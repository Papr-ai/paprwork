// Only reviewed, fixed commands below go to the shell. Never run recorded model strings.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "better-sqlite3";
import { useIsolatedPaprWorkspace } from "../setup/isolatedWorkspace.js";
import { executeBashCommand } from "../../src/core/tools/bash.js";
import { execShellCommand } from "../../src/core/utils/shellExec.js";
import { runWithToolContext } from "../../src/core/tools/context.js";
import {
  createTurnMetrics,
  summarizeTurnMetrics,
} from "../../src/gateway/services/agent/turnMetrics.js";
import {
  migrateTurnMetricsColumns,
  storeTurnMetrics,
} from "../../src/gateway/services/storage/turnMetricsStore.js";
import {
  describeDecisions,
  startDecision,
} from "../../src/core/tools/codeEmbed/searchTrace.js";
import { deviceHitsForGrep } from "../../src/core/tools/codeEmbed/runtime.js";
import { HINT_CHARS } from "../../src/core/tools/codeEmbed/observeSearch.js";
vi.mock("../../src/core/tools/codeEmbed/runtime.js", () => ({
  deviceHitsForGrep: vi.fn(),
}));
vi.mock("../../src/gateway/services/toolCapture/ToolCaptureService.js", () => ({
  scheduleBashCapture: vi.fn(),
}));
const ws = useIsolatedPaprWorkspace("review-shell");
const lookup = vi.mocked(deviceHitsForGrep);
const id = "11111111-1111-4111-8111-111111111111";
let cwd: string;
beforeEach(() => {
  cwd = join(ws.paprHome, "apps", id);
  mkdirSync(cwd, { recursive: true });
  writeFileSync(
    join(cwd, "data.ts"),
    "export const map = (r) => ({ fit: r.fit_score });\n",
  );
  writeFileSync(
    join(cwd, "view.ts"),
    `import {map} from './data';\nexport const card = row => row.fit;\n`,
  );
  writeFileSync(
    join(cwd, "sort.ts"),
    `import {map} from './data';\nexport const order=(a,b)=>a.fit-b.fit;\n`,
  );
  lookup.mockReset().mockResolvedValue({
    tier: "local",
    backend: "test",
    hits: [{ path: "view.ts", lineStart: 1, lineEnd: 2, score: 0.9 }],
  });
  vi.stubEnv("PAPR_GREP_CLOUD_MEMORY", "0");
  vi.stubEnv("PAPR_CODE_JEV_RERANK", "0");
  vi.stubEnv("SHELL", "/bin/bash");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
const run = (command: string) =>
  executeBashCommand(
    { command, cwd, env: {}, timeout: 5000 },
    { agent: { toolCallId: "sensitive-id" } },
  );
const commands: [string, boolean][] = [
  [`grep -nE 'fit_score|rating' *.ts | cut -c1-160 | head -20`, true],
  [
    `grep -rnIiE --include='*.ts' --exclude-dir=node_modules '(score|rating)' . | grep -iE '(fit|thesis)' | head -100`,
    true,
  ],
  [`grep -rn 'not_present' .`, true],
  [`grep -rn 'fit_score' .`, false],
  [`grep -n map data.ts`, false],
  [`grep -c '' *.ts`, false],
  [`printf 'score\\n' | grep score`, false],
  [`grep -rn 'bad[' .`, false],
  [`grep -rn fit .; false`, false],
  [`git -C . grep -n 'score' -- '*.ts'`, true],
  [`grep -rinE --include='*.ts' --exclude-dir=dist 'rating|score' .`, true],
  [`grep -n -e map -e 'fit_score' -- *.ts`, true],
  [`grep -rn fit . | grep never`, false],
  [`cd . && grep -n -B1 -A3 'score' *.ts`, true],
];
const rg = spawnSync("rg", ["--version"]).status === 0;
if (rg)
  commands.push(
    [`rg -n -i "thesis|score" --type ts`, true],
    [
      `rg -n -i "thesis|score" --glob '*.ts' -g '!node_modules' . | head -80`,
      true,
    ],
  );
test("rg is installed on the bench", () => {
  if (process.env.REQUIRE_RG === "1") expect(rg).toBe(true);
});
test.each(commands)(
  "exact stdout, stderr and exit code: %s",
  async (command, assist) => {
    if (command.startsWith("git ")) {
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync("git", ["add", "--", "data.ts", "view.ts"], { cwd });
    }
    const raw = await execShellCommand(command, { cwd, agentShell: true }).then(
      (r) => ({ ...r, code: 0 }),
      (e) => e,
    );
    const r = await run(command);
    expect(r.data?.stdout).toBe(raw.stdout ?? "");
    expect(r.data?.stderr).toBe(raw.stderr ?? "");
    expect(r.data?.exitCode).toBe(raw.code);
    expect(lookup).toHaveBeenCalledTimes(assist ? 1 : 0);
    if (assist) {
      expect(r.data?.searchHints).toContain("view.ts");
      if (command.startsWith("rg -n -i") && command.includes("thesis|score")) {
        // Both broad queries find the mapper but neither names fit_score.
        // Only one file matches so parallel rg cannot reorder the reference stdout.
        expect(r.data?.searchHints).toContain("fit_score → .fit");
        expect(r.data?.searchHints).toMatch(/Field link: .*sort\.ts:2/);
        expect(r.data?.searchHints).toMatch(/Field link: .*view\.ts:2/);
      }
      expect(r.data!.searchHints!.length).toBeLessThanOrEqual(HINT_CHARS);
    } else expect(r.data?.searchHints).toBeUndefined();
    if (command.endsWith("; false")) expect(r.success).toBe(false);
  },
  15000,
);
test("local trace persists positions, no private values; errors fail open", async () => {
  const metrics = createTurnMetrics();
  lookup.mockRejectedValueOnce(new Error("secret-test-error"));
  await runWithToolContext(
    "private-chat",
    async () => {
      const r = await run("grep -rn rating .");
      expect(r.data?.exitCode).toBe(1);
      expect(r.data?.searchHints).toBeUndefined();
      startDecision("rg", "app", "not-in-the-list").finish("timeout");
    },
    { turnMetrics: metrics },
  );
  const localSearchTrace = describeDecisions(metrics, [
    { toolCallId: "unrelated" },
    { toolCallId: "sensitive-id" },
  ]);
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE messages(id TEXT PRIMARY KEY); INSERT INTO messages VALUES('test')",
    );
    migrateTurnMetricsColumns(db);
    migrateTurnMetricsColumns(db);
    storeTurnMetrics(db, "test", {
      ...summarizeTurnMetrics(metrics),
      localSearchTrace,
    });
    const raw = db
      .prepare("SELECT turn_search_trace FROM messages")
      .pluck()
      .get() as string;
    expect(raw).not.toMatch(
      /rating|sensitive|private-chat|secret-test|not-in-the-list|\.ts/,
    );
    expect(JSON.parse(raw).events).toMatchObject([
      { route: "app", outcome: "error", call: 1 },
      { outcome: "timeout", call: null },
    ]);
  } finally {
    db.close();
  }
});
test("bounded per-turn metrics do not bleed to another turn", async () => {
  const metrics = createTurnMetrics();
  await runWithToolContext(
    "t",
    () => {
      for (let i = 0; i < 70; i++)
        startDecision("rg", "app").finish("filtered");
    },
    { turnMetrics: metrics },
  );
  expect(JSON.parse(describeDecisions(metrics, [])!).dropped).toBe(6);
  expect(describeDecisions(createTurnMetrics(), [])).toBeNull();
});

test.each([
  "warming",
  "timeout",
  "unavailable",
  "empty",
  "filtered",
  "shown",
] as const)("trace: %s", async (outcome) => {
  const metrics = createTurnMetrics();
  if (outcome !== "shown")
    lookup.mockResolvedValueOnce({
      tier: "local",
      backend: "test",
      hits:
        outcome === "filtered"
          ? [{ path: "noise.ts", score: 0.01, lineStart: 1, lineEnd: 2 }]
          : [],
      ...(["empty", "filtered"].includes(outcome)
        ? {}
        : { pending: outcome as "warming" | "timeout" | "unavailable" }),
    });
  const result = await runWithToolContext(
    "chat",
    () => run("grep -rn 'rating' ."),
    { turnMetrics: metrics },
  );
  const event = JSON.parse(
    describeDecisions(metrics, [{ toolCallId: "sensitive-id" }])!,
  ).events[0];
  expect(event).toMatchObject({ outcome, call: 0, route: "app" });
  expect(!!result.data?.searchHints).toBe(outcome === "shown");
});

test("guarded file tools return real matches without semantic assistance", async () => {
  vi.stubEnv("PAPR_CODE_EMBED", "0");
  const { searchFilesTool, searchAppFilesTool } =
    await import("../../src/core/tools/filesystem.js");
  const opts = {
    query: "fit_score",
    filePattern: "*.ts",
    caseSensitive: true,
    maxResults: 8,
  };
  const ctx = { toolCallId: "file-probe", messages: [] };
  writeFileSync(join(cwd, "flags.ts"), "// --version\n");
  const dash = await searchFilesTool.execute!(
    { ...opts, path: cwd, query: "--version" },
    ctx,
  );
  expect(dash).toMatchObject({
    success: true,
    data: { count: 1, matches: [{ line: 1, match: "--version" }] },
  });
  const scoped = await searchAppFilesTool.execute!({ ...opts, appId: id }, ctx);
  const folder = await searchFilesTool.execute!({ ...opts, path: cwd }, ctx);
  for (const result of [scoped, folder]) {
    expect(result).toMatchObject({
      success: true,
      data: {
        count: 1,
        truncated: false,
        matches: [{ line: 1, match: "fit_score" }],
      },
    });
    if (rg) expect(result).toMatchObject({ data: { engine: "rg" } });
    expect(result).not.toHaveProperty("data.semanticHits");
  }
  expect(lookup).not.toHaveBeenCalled();
});
