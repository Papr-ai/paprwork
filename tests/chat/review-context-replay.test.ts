import { ContextStore } from "../../src/core/tools/contextSearch/store.js";
import { searchContext } from "../../src/core/tools/contextSearch/search.js";
import {
  chatUnits,
  docUnits,
} from "../../src/core/tools/contextSearch/units.js";
import { expect, test } from "vitest";
import { routeSearch } from "../../src/core/tools/codeEmbed/grepRoute.js";
import { searchIntents } from "../../src/core/tools/codeEmbed/grepSyntax.js";
import { codeSearchQuery } from "../../src/core/tools/codeEmbed/searchQuery.js";
const root = "/lab/Papr/orgs/o/namespaces/n";
const id = "11111111-1111-4111-8111-111111111111";
const app = `${root}/apps/${id}`;
const route = (command: string, cwd = root) =>
  routeSearch(command, { cwd, paprRoot: root, checkDisk: false, home: "/lab" });
test.each([
  ["Chats", "chat", "skip the batch"],
  ["documents", "doc", "review rubric"],
  ["workspace", "context", "review preferences"],
  ["repos/example", "context", "review stages"],
  ["apps/" + id, "app", "exclude skipped people"],
  ["Jobs/" + id + "/code", "job", "preserve decisions"],
])(
  "identical question does not select the wrong corpus: %s",
  (dir, scope, question) => {
    const r = route('rg -n "score|status" .', `${root}/${dir}`);
    expect(r?.scope).toBe(scope);
    expect(codeSearchQuery(r!.pattern, question, {})).toBe(
      "score status\n" + question,
    );
  },
);
test("quoted titles, same-workspace paths, aliases, and cwd overrides", () => {
  expect(
    route(`grep -n "score" "$PAPR_HOME/Chats/Review Notes.txt"`, app)?.scope,
  ).toBe("chat");
  expect(route(`cd "\${PAPR_HOME}/documents" && rg -n score`, app)?.scope).toBe(
    "doc",
  );
  expect(
    route(`BASE="$PAPR_HOME/apps/${id}"; cd "$BASE" && rg -n -g '*.ts' score`)
      ?.scope,
  ).toBe("app");
  expect(
    route(`grep -rn title ~/Papr/orgs/o/namespaces/n/workspace/`)?.scope,
  ).toBe("context");
  expect(route("git -C /lab/dev/example grep -n score -- src")?.scope).toBe(
    "repo",
  );
});
test.each([
  `rg -e topic -e "$HOME" .`,
  `rg -e topic --regexp "$PAPR_HOME" .`,
  `P=/local/private; rg -e topic -e "$P" .`,
  `git -C . grep -e topic -e "$HOME" -- src`,
  `rg "$PAPR_HOME" .`,
  `rg score ${root}/chats.db`,
  `rg score ${root}/apps`,
  `rg score ${root}/apps/not-an-id`,
  `rg score ${root}/apps/${id} ${root}/Chats/`,
  `rg score ${root}/apps/${id} ${root}/Jobs/${id}`,
  `rg score ${root}2/apps/${id}`,
  `cd ${root}/apps/${id} && rg score ../../Chats`,
  `cd ${app}; cat notes | grep score`,
  `ps aux | grep score`,
  `grep -n score -`,
  `echo 'grep -rn score ${app}'`,
  `grep score "$UNKNOWN_DIR"`,
  `rg score "$(pwd)"`,
  `rg scope . || rg fallback .`,
  `rg --files .`,
  `rg -f patterns .`,
  `rg 'unterminated .`,
  `python3 - <<'EOF'\nrg score .\nEOF\nrg extra .`,
  `cat <<X\ngrep score ${app}\nX`,
  `grep -rn score . > output`,
  `cat notes | rg score`,
  `rg -n --mystery value score .`,
  `cd '$PAPR_HOME/apps/${id}' && rg x .`,
  `rg -n -e score /lab/Papr/orgs/other/namespaces/n/apps/${id}`,
])("no implicit retrieval: %s", (cmd) => {
  expect(route(cmd, app)).toBeUndefined();
});
test("bounded observation, no expansion of arbitrary variables", () => {
  expect(searchIntents("rg " + "a".repeat(33000))).toEqual([]);
  expect(searchIntents('rg "$TOKEN" .')).toEqual([]);
  expect(searchIntents('rg "$(echo x)" .')).toEqual([]);
});

// Deliberately overlapping vocabulary and an obsolete document. Exercise the shipped
// retrieval path (not just the shell parser), offline, with unambiguous gold refs.
const decisions = [
  [
    "exclusions",
    "skipped people export",
    "Skipped people must be absent from both the batch and its CSV export.",
  ],
  [
    "membership",
    "list membership stage",
    "List membership is independent of outreach stage; one person can belong to several lists.",
  ],
  [
    "sorting",
    "thesis card sorting",
    "The thesis rating is separate from the stored score used for card sorting.",
  ],
  [
    "rubric",
    "rubric editor shortcut",
    "The rubric editor must not fire a global shortcut when typing in a field.",
  ],
  [
    "refresh",
    "refresh decisions mail",
    "Refresh research only. Preserve existing decisions. Do not send mail.",
  ],
] as const;
test.each(decisions)("review decision: %s", async (ref, question, answer) => {
  const store = ContextStore.open(":memory:");
  try {
    for (const [messageId, query, content] of decisions) {
      store.replaceSource(
        messageId,
        "v1",
        chatUnits({
          chatId: "review",
          messageId,
          title: "Review",
          role: "user",
          content,
          ts: "2026-01-01T00:00:00Z",
        }),
      );
      store.replaceSource(
        "old-" + messageId,
        "v1",
        docUnits("old-" + messageId, "# Old draft\n" + query + " " + query),
      );
    }
    const r = route(`rg -n '${question}' .`, root + "/Chats");
    if (r?.scope !== "chat") throw new Error("lost chat route");
    const result = await searchContext(
      r.pattern,
      { store },
      { kind: r.scope, k: 3 },
    );
    expect(result.hits[0]).toMatchObject({ ref, text: answer });
    expect(result.hits.every((h) => h.kind === "chat")).toBe(true);
  } finally {
    store.close();
  }
});
