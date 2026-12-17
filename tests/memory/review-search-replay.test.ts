import { afterEach, describe, expect, test, vi } from "vitest";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  session,
  opus,
  neon,
} from "../../scripts/curation-bench/review-searches.js";
import { routeSearch } from "../../src/core/tools/codeEmbed/grepRoute.js";
import { searchIntents } from "../../src/core/tools/codeEmbed/grepSyntax.js";
import { fieldLinks } from "../../src/core/tools/codeEmbed/fieldLinks.js";
import {
  codePointerBlock,
  readCorpus,
} from "../../src/core/tools/codeSearchV2.js";
import { useIsolatedPaprWorkspace } from "../setup/isolatedWorkspace.js";
const root = "/lab/Papr/orgs/o/namespaces/n",
  id = "11111111-1111-4111-8111-111111111111";
const app = `${root}/apps/${id}`,
  job = `${root}/Jobs/22222222-2222-4222-8222-222222222222/code`;
const route = (c: string, cwd = app) =>
  routeSearch(c, { paprRoot: root, cwd, checkDisk: false });
for (const [name, rows] of Object.entries({ opus, neon })) {
  describe(name, () => {
    test("frozen sample size", () => expect(rows).toHaveLength(14));
    test.each(rows)("%s case %#", (scope, cmd, term) => {
      const cwd =
        scope === "app"
          ? app
          : scope === "job"
            ? job
            : job.replace("/Jobs/", "/apps/../../Jobs/");
      const r = route(cmd, cwd);
      if (scope === "invalid") {
        expect(r).toBeUndefined();
        return;
      }
      expect(r?.scope).toBe(scope);
      expect(r?.mode).toBe("discover");
      expect(r?.pattern.split("|")[0]).toContain(term);
      expect(searchIntents(cmd)).toHaveLength(1);
    });
  });
}
test.each(session)("review: %s", (name, cmd, term) => {
  const cwd = name === "job guard" ? job : app;
  for (const r of [route(cmd, cwd), route(`cd "${cwd}" && ${cmd}`, root)]) {
    expect(r?.scope).toBe(cwd === job ? "job" : "app");
    expect(r?.mode).toBe("discover");
    expect(r?.pattern).toContain(term);
  }
});
test.each([
  [`grep -ni -B1 -A3 -E 'score|rating' *.ts | head -40`, "score|rating"],
  [`grep -C 2 -m3 -e score -e 'stage|skip' -- *.ts`, "score|stage|skip"],
  [`rg -C3 -t ts -g '!dist/*' --glob='*.ts' --regexp=score .`, "score"],
  [`git -C . grep -n -E 'a|b' -- '*.ts'`, "a|b"],
  [`rg -- '-g' .`, "-g"],
  [`rg -g'*.ts' 'hello; world && foo' .`, "hello; world && foo"],
  [
    String.raw`rg "\bscore\b|say \"yes\"" --type ts`,
    String.raw`\bscore\b|say "yes"`,
  ],
  [`grep -rnE 'a|b' . 2>/dev/null | grep -v bad`, "a|b"],
  [`grep -c '' data.ts; rg -n 'label|tags'`, "label|tags"],
])("parse %s", (cmd, pattern) =>
  expect(route(cmd)).toMatchObject({ scope: "app", pattern, mode: "discover" }),
);
test("known targets and machine answers should not be expanded", () => {
  expect(route("grep -n x file.ts")?.mode).toBe("explicit");
  expect(route('grep -c "" file.ts')?.mode).toBe("count");
  expect(route("rg -q foo .")?.mode).toBe("count");
  expect(route("rg --json foo .")?.mode).toBe("count");
  expect(route("rg -n score . | cut -c1-50 | wc -l")?.mode).toBe("count");
  expect(route("git grep score data.ts")?.mode).toBe("explicit");
  expect(route("grep -r --color score .")?.pattern).toBe("score");
});
const files = [
  {
    path: "data.ts",
    text: "export const map = (r) => ({ fit: Number(r.fit_score ?? 0), thesis: r.thesis_score });",
  },
  {
    path: "view.ts",
    text: `import {map} from './data';\nexport function card(row){return row.fit;}`,
  },
  {
    path: "sort.ts",
    text: `import {map} from './data';\nexport const order = (a,b)=>a.fit-b.fit;`,
  },
  { path: "noise.ts", text: `const unrelated = widget.fit;` },
  {
    path: "tests/fake.ts",
    text: `import {map} from '../data';\nconst ignored = row.fit;`,
  },
];
test("explicit mapping plus consumers, no unrelated names, no competing producer", () => {
  expect(fieldLinks(files, "fit_score|rating", ["data.ts"])).toEqual([
    "Field link: fit_score → .fit (data.ts:1); possible uses: view.ts:2, sort.ts:2",
  ]);
  expect(fieldLinks(files, "unrelated", ["data.ts"])).toEqual([]);
  expect(fieldLinks(files, "fit_score", [])).toEqual([]);
  expect(
    fieldLinks(
      [...files, { path: "other.ts", text: "const x={fit: o.other_value}" }],
      "fit",
      ["data.ts"],
    ),
  ).toEqual([]);
});
test("compound names match whole identifier components, never substrings or unanchored files", () => {
  const other = [
    {
      path: "convert.ts",
      text: "export const convert = r => ({ eta: r.expectedArrivalDate, total: r.cost_cents });",
    },
    {
      path: "render.ts",
      text: `import {convert} from './convert';\nexport const label = item => item.eta + item.total;`,
    },
    { path: "other.ts", text: `const ignored = another.eta;` },
  ];
  expect(fieldLinks(other, "ARRIVAL|cents", ["convert.ts"])).toEqual([
    "Field link: expectedArrivalDate → .eta (convert.ts:1); possible uses: render.ts:2",
    "Field link: cost_cents → .total (convert.ts:1); possible uses: render.ts:2",
  ]);
  expect(fieldLinks(other, "arriv|cent", ["convert.ts"])).toEqual([]);
  expect(fieldLinks(other, "arrival", ["render.ts"])).toEqual([]);
});
describe("live code path in a synthetic project", () => {
  const ws = useIsolatedPaprWorkspace("review-search");
  afterEach(() => vi.unstubAllEnvs());
  test("all model plans resolve the same way with real workspace path checks", () => {
    const appCwd = join(ws.paprHome, "apps", id);
    const jobCwd = join(
      ws.paprHome,
      "Jobs",
      "22222222-2222-4222-8222-222222222222",
      "code",
    );
    for (const dir of [appCwd, jobCwd]) mkdirSync(dir, { recursive: true });
    for (const f of [
      "app",
      "boot",
      "data",
      "view",
      "sort",
      "list",
      "filters",
      "role",
      "sheet",
      "intros",
      "introbody",
    ])
      writeFileSync(join(appCwd, f + ".ts"), "// fixture");
    writeFileSync(join(jobCwd, "refresh.py"), "# fixture");
    for (const [kind, command] of [...opus, ...neon]) {
      const cwd =
        kind === "app"
          ? appCwd
          : kind === "job"
            ? jobCwd
            : `${appCwd}/../../../Jobs/untrusted`;
      const result = routeSearch(command, { cwd, paprRoot: ws.paprHome });
      if (kind === "invalid") expect(result).toBeUndefined();
      else
        expect(result).toMatchObject({
          scope: kind,
          mode: "discover",
          path: kind === "app" ? appCwd : join(jobCwd, ".."),
        });
    }
  });
  test("ranked block gives a checkable field link even when grep already printed the mapper", async () => {
    vi.stubEnv("PAPR_CODE_JEV_RERANK", "0");
    const projectRoot = join(ws.paprHome, "apps", id);
    for (const { path, text } of files) {
      const file = join(projectRoot, path);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, text);
    }
    const block = await codePointerBlock({
      projectRoot,
      pattern: "fit_score|thesis",
      query: "score",
      command: "rg score",
      grepHits: ["data.ts"],
      memoryHits: [{ path: "data.ts", score: 0.92 }],
    });
    expect(block).toMatch(/fit_score → \.fit .*sort.ts:2/);
    expect(block).not.toContain("noise.ts");
  });
  test("source links must not include files outside the graph's root", async () => {
    const cwd = join(ws.paprHome, "apps", id);
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "valid.ts"), "export const count = 1;");
    writeFileSync(join(ws.homeDir, "other.ts"), "outside");
    symlinkSync(join(ws.homeDir, "other.ts"), join(cwd, "linked.ts"));
    const code = await readCorpus([{ dir: cwd, prefix: "" }]);
    expect(code.map((f) => f.path)).toEqual(["valid.ts"]);
  });
  test("symlink to a different scope never borrows its index", () => {
    const cwd = join(ws.paprHome, "apps", id);
    mkdirSync(cwd, { recursive: true });
    symlinkSync(ws.homeDir, join(cwd, "elsewhere"), "dir");
    expect(
      routeSearch("rg score elsewhere/*.ts", { cwd, paprRoot: ws.paprHome }),
    ).toBeUndefined();
  });
});

test("repeated matches in one file cannot exhaust the distinct-file budget", async () => {
  const { grepHitFiles } =
    await import("../../src/core/tools/codeSearchGrepHits.js");
  const noise = Array.from(
    { length: 590 },
    (_, i) => `./many.ts:${i + 1}:score ${"x".repeat(100)}\n`,
  ).join("");
  const anchor = "./data.ts:1:fit_score\n";
  for (const out of [noise + anchor, anchor + noise]) {
    expect(grepHitFiles(out)).toContain("data.ts");
    expect(grepHitFiles(out + "./extra.ts:1:score\n", 2).sort()).toEqual([
      "data.ts",
      "many.ts",
    ]);
    expect(grepHitFiles(out, 0)).toEqual([]);
  }
  expect(grepHitFiles(noise.repeat(2) + anchor)).not.toContain("data.ts");
});
