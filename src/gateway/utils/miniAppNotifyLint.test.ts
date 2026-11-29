import { describe, expect, it } from "vitest";
import { checkMiniAppNotifyPatterns } from "./miniAppNotifyLint.js";

const meta = JSON.stringify({ notifications: { kinds: [{ id: "task.assigned", label: "Assigned to you", level: "priority" }, { id: "mention" }] } });

describe("notify lint", () => {
  it("flags undeclared kinds and reserved declarations, passes declared ones", () => {
    const files = new Map([["app.ts", `await papr.notify({ kind: "task.assigned", title: t });\nawait papr.notify({ title: t, kind: 'deal.won' });`]]);
    const issues = checkMiniAppNotifyPatterns(files, meta);
    expect(issues.map((i) => [i.rule, i.file, i.line])).toEqual([
      ["notify-kind-invalid", "metadata.json", undefined],
      ["notify-kind-undeclared", "app.ts", 2],
    ]);
  });

  it("warns on notification.show and new Notification, ignores dist/ and other files", () => {
    const files = new Map([
      ["main.ts", `window.paprAPI.invoke('notification.show', { title });\nnew Notification("hi");`],
      ["dist/app.js", `papr.notify({ kind: "nope", title })`],
      ["notes.md", `papr.notify({ kind: "nope" })`],
    ]);
    expect(checkMiniAppNotifyPatterns(files, undefined).map((i) => [i.rule, i.line])).toEqual([
      ["notify-use-papr-notify", 1], ["notify-use-papr-notify", 2],
    ]);
  });
});
