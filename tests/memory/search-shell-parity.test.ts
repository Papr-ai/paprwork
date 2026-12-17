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
  runningCodeEmbedRuntime: vi.fn(),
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

test("a discovery hint reaches a capped prompt without changing the full shell output", async () => {
  const { truncateToolResultForModelContext, truncateToCharLimit } =
    await import("../../src/gateway/services/agent/toolResultTruncation.js");
  const { compactStaleToolResults } =
    await import("../../src/gateway/services/agent/compactToolResults.js");
  writeFileSync(
    join(cwd, "many.ts"),
    ("// score " + "x".repeat(100) + "\n").repeat(590),
  );
  // Reproduce the Linux traversal ordering even on macOS. The mapping comes last.
  const result = await run(`grep -nEi 'score|thesis' many.ts data.ts`);
  expect(result.data!.stdout!.length).toBeGreaterThan(50000);
  expect(result.data!.stdout).not.toContain("Field link:");
  const id = "call_000000000011111111112222222222",
    name = "bash";
  const full = JSON.stringify(result, null, 2);
  const clipped = truncateToolResultForModelContext(full, id, name);
  expect(clipped.length).toBeLessThanOrEqual(40000);
  expect(result.data!.stdout!.indexOf("data.ts:1:")).toBeGreaterThan(50000);
  expect(clipped.includes("fit_score → .fit")).toBe(true);
  const caller = {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: {} }],
  };
  const context = [
    { role: "user", content: "show the sorted cards" },
    caller,
    {
      role: "toolResult",
      toolName: name,
      toolCallId: id,
      content: [{ type: "text", text: clipped }],
    },
  ];
  compactStaleToolResults(context, { historyTokenBudget: 100 });
  const next = (context[2] as { content: { text: string }[] }).content[0].text;
  for (const text of [
    next,
    truncateToCharLimit(JSON.stringify(result), 400, id, name),
  ]) {
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text).toContain("fit_score → .fit");
    expect(text).toContain("sort.ts:2");
    expect(text).toContain("view.ts:2");
    expect(text).toContain("score");
    expect(text).toContain("stdout");
    expect(text).toContain("get_full_tool_result");
    expect(text).toContain(id);
  }
  expect(JSON.stringify(result, null, 2)).toBe(full);
});

test("tight previews use real file tool metadata, never embedded output text", async () => {
  const { truncateToCharLimit: cut } =
    await import("../../src/gateway/services/agent/toolResultTruncation.js");
  const { compactStaleToolResults: compact } =
    await import("../../src/gateway/services/agent/compactToolResults.js");
  const { runningCodeEmbedRuntime } =
    await import("../../src/core/tools/codeEmbed/runtime.js");
  vi.mocked(runningCodeEmbedRuntime).mockResolvedValueOnce({} as never);
  writeFileSync(
    join(cwd, "many.ts"),
    ("// datum " + "x".repeat(150) + "\n").repeat(62),
  );
  const { searchAppFilesTool } =
    await import("../../src/core/tools/filesystem.js");
  const result = await searchAppFilesTool.execute!(
    {
      query: "datum",
      filePattern: "*.ts",
      caseSensitive: true,
      maxResults: 100,
      appId: id,
    },
    { toolCallId: "meta", messages: [] },
  );
  const full = JSON.stringify(result);
  expect(full.length).toBeGreaterThan(10000);
  expect(result).toMatchObject({
    success: true,
    data: { count: 62, semanticHits: { hits: [{ path: "view.ts" }] } },
  });
  for (const toolName of ["search_app_files", "search_files"]) {
    const call = { toolName, toolCallId: "meta" };
    const data = [
      { role: "user", content: "search" },
      {
        role: "assistant",
        content: [{ type: "tool-call", ...call, input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            ...call,
            output: { type: "json", value: JSON.parse(full) },
          },
        ],
      },
    ];
    compact(data, { historyTokenBudget: 100 });
    const text = (data[2] as any).content[0].output.value;
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text).toContain("view.ts:1-2");
    expect(text).toContain("62 matches");
    expect(text).toContain("get_full_tool_result");
  }
  const decoy = JSON.stringify({
    success: true,
    data: {
      stdout: "x".repeat(800) + '"searchHints":"FAKE"' + "x".repeat(800),
      exitCode: 0,
    },
  });
  expect(cut(decoy, 400, "id", "bash")).not.toContain("Hint:");
  expect(cut(full, 50, "id", "search_files").length).toBeLessThanOrEqual(50);
  expect(cut(full, null, "id", "search_files")).toBe(full);
  expect(cut(full, 400, "id", "read_file")).not.toContain("Hint:");
});

test("guarded file search only accepts a single app id when joining a project root", async () => {
  const { searchAppFilesTool, searchFilesTool } =
    await import("../../src/core/tools/filesystem.js");
  const ctx = { toolCallId: "path-test", messages: [] };
  const input = {
    query: "score",
    filePattern: "*.ts",
    caseSensitive: true,
    maxResults: 10,
    appId: "../apps/" + id,
  };
  for (const result of [
    await searchAppFilesTool.execute!(input, ctx),
    await searchFilesTool.execute!({ ...input, path: ws.paprHome }, ctx),
  ])
    expect(result).toMatchObject({ success: false });
  expect(lookup).not.toHaveBeenCalled();
});

test("rg exits with a search error for a malformed query, not a successful empty answer", async () => {
  const { searchAppFilesTool } =
    await import("../../src/core/tools/filesystem.js");
  const result = await searchAppFilesTool.execute!(
    {
      query: "score[",
      filePattern: "*.ts",
      caseSensitive: true,
      maxResults: 5,
      appId: id,
    },
    { toolCallId: "bad-query", messages: [] },
  );
  expect(result).toMatchObject({ success: false, type: "search_error" });
  expect(lookup).not.toHaveBeenCalled();
});

test("file search stops at its global match budget; excludes dependency folders", async () => {
  const { searchAppFilesTool } =
    await import("../../src/core/tools/filesystem.js");
  vi.stubEnv("PAPR_CODE_EMBED", "0");
  mkdirSync(join(cwd, "node_modules"));
  writeFileSync(join(cwd, "node_modules", "drop.ts"), "const onlyVendor=1;");
  for (let i = 0; i < 23; i++)
    writeFileSync(join(cwd, `row-${i}.ts`), `// pattern-Å-€-📖`);
  const run = (query: string) =>
    searchAppFilesTool.execute!(
      {
        query,
        filePattern: "*.ts",
        caseSensitive: true,
        maxResults: 3,
        appId: id,
      },
      { toolCallId: "result-budget", messages: [] },
    );
  expect(await run("onlyVendor")).toMatchObject({
    success: true,
    data: { count: 0 },
  });
  const response = await run("pattern-Å-€-📖");
  expect(response).toMatchObject({
    success: true,
    data: { count: 3, truncated: true, truncatedReason: "max_results" },
  });
});

test("guarded file tools reject explicitly selected directory links before either lookup", async () => {
  const { symlinkSync } = await import("node:fs");
  const { searchFilesTool } =
    await import("../../src/core/tools/filesystem.js");
  const target = join(ws.homeDir, "elsewhere");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "a.ts"), "const needle = 1;");
  const alias = join(cwd, "alias");
  symlinkSync(target, alias, "dir");
  const r = await searchFilesTool.execute!(
    {
      query: "needle",
      path: alias,
      filePattern: "*.ts",
      caseSensitive: true,
      maxResults: 20,
    },
    { toolCallId: "dir-link", messages: [] },
  );
  expect(r).toMatchObject({ success: false, type: "search_error" });
  expect(lookup).not.toHaveBeenCalled();
});
