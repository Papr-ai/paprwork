import { describe, expect, it } from "vitest";
import vm from "node:vm";
import { renderBuildCardHtml } from "./buildCard.js";
import { BUILD_VIEW_JS } from "../../../resources/mini-app-sdk/papr-build-view.js";

const view = () => {
  const ctx: Record<string, unknown> = {};
  vm.runInNewContext(`${BUILD_VIEW_JS}\nthis.renderBuild = renderBuild; this.buildTitle = buildTitle;`, ctx);
  return ctx as { renderBuild: (r: unknown, o?: unknown) => string; buildTitle: (r: unknown) => string };
};

describe("build view", () => {
  const run = {
    runId: "r", status: "running", startedAt: new Date(Date.now() - 95_000).toISOString(),
    progress: {
      say: "Adding the follow-up job.", looks: { files: 3, searches: 1 }, helper: "Product Architect",
      items: [{ kind: "data", label: "Leads table", detail: "database" }, { kind: "screen", label: "board.ts", detail: "new file" }],
      app: { title: "Leads CRM" },
    },
  };

  it("live: Pen's words, quiet look counts, the helper, made so far", () => {
    const html = view().renderBuild(run, { limit: 5 });
    expect(html).toContain("Adding the follow-up job.");
    expect(html).toContain("read 3 files · 1 search");
    expect(html).toContain("Product Architect");
    expect(html).toContain("Leads table");
    expect(html).toContain("1:3"); // elapsed 1:35
    expect(view().buildTitle(run)).toBe("Building Leads CRM");
  });

  it("escapes everything Pen wrote", () => {
    const html = view().renderBuild({ ...run, progress: { ...run.progress, say: "<img src=x onerror=1>" } });
    expect(html).not.toContain("<img src=x");
  });

  it("question and failure states", () => {
    expect(view().renderBuild({ status: "needs_input", message: "Which sheet?" })).toContain("Which sheet?");
    expect(view().renderBuild({ status: "failed", error: "Out of credits" })).toContain("Out of credits");
    expect(view().buildTitle({ status: "needs_input" })).toBe("Pen has a question");
  });

  it("receipt tallies what was made", () => {
    expect(view().renderBuild({ ...run, status: "done" }, { receipt: true })).toContain("1 data change");
  });

  it("card polls papr_build_status through the host, no network of its own", () => {
    const html = renderBuildCardHtml();
    expect(html).toContain('name: "papr_build_status"');
    expect(html).not.toMatch(/fetch\(/);
  });
});
