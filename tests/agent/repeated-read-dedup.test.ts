import { expect, test } from "vitest";
import { compactDuplicateReads } from "../../src/gateway/services/agent/repeatedReadDedup.js";
import { compactStaleToolResults } from "../../src/gateway/services/agent/compactToolResults.js";

const user = { role: "user", content: "review" };
function pair(id: string, appId = "a", content = "x".repeat(3000), extra = {}) {
  const toolName = "read_app_file";
  return [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolName,
          toolCallId: id,
          input: { appId, filename: "data.ts" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName,
          toolCallId: id,
          output: {
            type: "json",
            value: {
              success: true,
              data: { filename: "data.ts", content, ...extra },
            },
          },
        },
      ],
    },
  ];
}
test("only pressure compaction replaces the duplicate, leaving prefix, storage and tool pairs intact", () => {
  const original = [user, ...pair("first"), ...pair("second")];
  const copy = structuredClone(original);
  compactStaleToolResults(copy, {
    keepLastBatches: 1,
    historyTokenBudget: 100000,
  });
  expect(copy).toEqual(original);
  const stats = compactStaleToolResults(copy, {
    keepLastBatches: 1,
    historyTokenBudget: 100,
  });
  expect(stats.bytesAfter).toBeLessThan(stats.bytesBefore - 2000);
  // Existing compactor serializes SDK JSON as text. The content remains identical.
  expect(JSON.parse((copy[2] as any).content[0].output.value)).toEqual(
    (original[2] as any).content[0].output.value,
  );
  expect(copy[3]).toEqual(original[3]);
  expect(JSON.stringify(copy.at(-1))).toContain("identical to tool call first");
  expect(JSON.stringify(original.at(-1))).toContain("xxxx");
});
test("changed, cut, failed, other apps and new turns are not collapsed", () => {
  for (const next of [
    pair("b", "other"),
    pair("b", "a", "z".repeat(3000)),
    pair("b", "a", undefined, { truncated: true }),
    [user, ...pair("b")],
  ]) {
    expect(compactDuplicateReads([user, ...pair("a"), ...next], 3)).toBe(0);
  }
  const failed = JSON.parse(
    JSON.stringify(pair("b")).replace('"success":true', '"success":false'),
  );
  expect(compactDuplicateReads([user, ...pair("a"), ...failed], 3)).toBe(0);
  expect(
    compactDuplicateReads(
      [user, ...pair("a", "a", undefined, { truncated: true }), ...pair("b")],
      3,
    ),
  ).toBe(0);
});
test("Pi and legacy formats: match exact tool call and range, not just file text", () => {
  for (const pi of [true, false]) {
    const make = (id: string, offset: number) => {
      const value = JSON.stringify({
        success: true,
        data: { path: "x.ts", content: "abc".repeat(1024) },
      });
      return [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id,
              name: "read_file",
              arguments: { path: "x.ts", offset },
            },
          ],
        },
        pi
          ? {
              role: "toolResult",
              toolCallId: id,
              content: [{ type: "text", text: value }],
            }
          : {
              role: "tool",
              content: [{ type: "tool-result", toolCallId: id, result: value }],
            },
      ];
    };
    expect(
      compactDuplicateReads([user, ...make("a", 1), ...make("b", 2)], 3),
    ).toBe(0);
    expect(
      compactDuplicateReads([user, ...make("a", 1), ...make("b", 1)], 3),
    ).toBe(1);
  }
});
