import { CARD_CSS } from "../../../resources/mini-app-sdk/papr-card-style.js";
import { describe, expect, it } from "vitest";
import vm from "node:vm";
import { renderBuildCardHtml } from "./buildCard.js";
import { BUILD_VIEW_JS, BUILD_CSS } from "../../../resources/mini-app-sdk/papr-build-view.js";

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
    expect(view().buildTitle(run)).toBe("Leads CRM");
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

  it("question: tappable options + Something else on the card, a plain list on the page", () => {
    const q = { status: "needs_input", progress: { ask: { question: "Should I send them?", options: ["Let me check first", "Send them now"], recommended: 0 } } };
    const card = view().renderBuild(q, { choose: { other: false, answered: "" } });
    expect(card).toContain('data-act="pick" data-i="1"');
    expect(card).toContain("Something else");
    expect(card).toContain("Pen's pick");
    expect(view().renderBuild(q, { choose: { other: true, answered: "" } })).toContain('id="bv-other-in"');
    expect(view().renderBuild(q, { choose: { other: false, answered: "Send them now" } })).toContain("You answered: <b>Send them now");
    expect(card).toContain("Pen asks");
  });

  it("live: shows Pen's thinking, else what it's doing, Getting started… before Pen says anything", () => {
    const r = (p: object) => view().renderBuild({ status: "running", progress: p });
    expect(r({ say: "I should check their apps first." })).toContain("I should check their apps first.");
    expect(r({ doing: "Building the screens" })).toContain("Building the screens");
    expect(r({ say: "Adding the board.", doing: "Building the screens" })).toMatch(/Adding the board\.[\s\S]*bv-looks">Building the screens/);
    expect(r({})).toContain("Getting started…");
  });

  it("live line: Pen's mark animates beside it, time on the right; no Live chip", () => {
    const h = view().renderBuild({ status: "running", startedAt: new Date().toISOString(), progress: { say: "Setting up the list." } });
    expect(h).toMatch(/bv-now[\s\S]*bv-pen[\s\S]*Setting up the list\.[\s\S]*bv-time/);
    expect(h).not.toContain("Live");
  });

  it("long lists fold: +N earlier on Made so far, +N done on a long plan", () => {
    const items = Array.from({ length: 8 }, (_, i) => ({ kind: "screen", label: "f" + i, detail: "" }));
    const plan = Array.from({ length: 7 }, (_, i) => ({ id: "s" + i, text: "Step " + i, status: i < 4 ? "completed" : i === 4 ? "in_progress" : "pending" }));
    const h = view().renderBuild({ status: "running", progress: { items, plan } }, { limit: 5 });
    expect(h).toContain("+3 earlier");
    expect(h).toContain("+3 done");
    expect(h).not.toContain(">Step 0<");
    expect(h).toContain(">Step 3<");
  });

  it("raster icons fill the tile and are never inverted in dark mode", () => {
    expect(CARD_CSS).toMatch(/\[data-theme=dark\] \.pt-ic:not\(\.pt-photo\) img\{filter:invert\(1\)\}/);
    expect(CARD_CSS).toMatch(/\.pt-ic\.pt-photo\{[^}]*inset:0/);
  });

  it("live line wraps to two lines and ends in an ellipsis instead of one clipped line", () => {
    const css = BUILD_CSS;
    expect(css).toMatch(/\.bv-now \.bv-say\{[^}]*-webkit-line-clamp:2/);
    expect(css).not.toMatch(/\.bv-now \.bv-say\{[^}]*white-space:nowrap/);
    expect(view().buildTitle({ status: "running", progress: { app: { title: "Client Tier Tracker" } } })).toBe("Client Tier Tracker");
    expect(view().buildTitle({ status: "running", progress: {} })).toBe("Pen is working");
  });

  it("receipt tallies what was made, and shows Pen's plan", () => {
    expect(view().renderBuild({ ...run, status: "done" }, { receipt: true })).toContain("1 data change");
    const planned = { ...run, status: "done", progress: { ...run.progress, plan: [{ text: "Create app shell", status: "completed" }, { text: "Publish", status: "pending" }] } };
    const html = view().renderBuild(planned, { receipt: true });
    expect(html).toContain("Pen's plan");
    expect(html).toContain("Create app shell");
  });

  it("card polls the app-only papr_build_card_status through the host, no network of its own", () => {
    const html = renderBuildCardHtml();
    expect(html).toContain('name: "papr_build_card_status"');
    expect(html).not.toMatch(/fetch\(/);
  });
});

describe("build card Expand", () => {
  const html = renderBuildCardHtml();
  it("opens the app in the card (fullscreen), never posts a chat message", () => {
    expect(html).not.toContain('ask("Open "');
    expect(html).toContain('expand(app, b)');
    expect(html).toContain('"ui/request-display-mode", { mode: "fullscreen" }');
    expect(html).toContain('name: "papr_card_html"');
    expect(html).toContain('availableDisplayModes: ["inline", "fullscreen"]');
  });
  it("Expand never opens a link: Open in {app} is the only way out", () => {
    const expand = /async function expand[\s\S]*?\n}\n/.exec(html)![0];
    expect(expand).not.toContain("link(");
    expect(expand).toContain("The full app isn't available here");
  });
  it("finds the app from its URL when the run has no namespaceId/slug", () => {
    const js = /function refOf[\s\S]*?\n}\n/.exec(html)![0];
    const refOf = new Function(js + "return refOf;")();
    expect(refOf({ url: "https://apps-dev.papr.ai/68eiMqdFfd/todos/" })).toMatchObject({ namespaceId: "68eiMqdFfd", slug: "todos" });
    expect(refOf({ namespaceId: "n", slug: "s", url: "https://x/a/b/" })).toMatchObject({ namespaceId: "n", slug: "s" });
  });
  it("finished card shows the app live, and Pen's words without markdown or the bare link", () => {
    expect(html).toContain('id="pc-prev"');
    expect(html).toContain("showPreview(app)");
    const js = /function plain[\s\S]*?\n}\n/.exec(html)![0];
    const plain = new Function(js + "return plain;")();
    expect(plain("Your **Todos** app is live at **https://apps-dev.papr.ai/68eiMqdFfd/todos/**", true)).toBe("");
    expect(plain("Built **Todos**. Add tasks. Live at https://x.y/a/b/", true)).toBe("Built Todos. Add tasks.");
  });
  it("a stopped build says Stopped, offers Start again, and never shows Built by Pen or a preview", () => {
    const html = renderBuildCardHtml();
    expect(html).toContain("run.stopped && !app.published");
    expect(html).toContain('halted ? "Stopped"');
    expect(html).toContain("Start again");
    expect(html).toContain("done && !halted && !flipped");
  });

  it("the card script still parses", () => {
    const js = /<script type="module">([\s\S]*)<\/script>/.exec(html)![1];
    expect(() => new vm.Script(js)).not.toThrow();
  });
});
