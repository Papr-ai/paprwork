/**
 * apps.papr.ai/build/{runId}: watch Pen build an app, live (the link Pen SMS texts, and the
 * "watch on the web" link from the papr_build_app card). Same view as the card (papr-build-view.ts).
 *
 *   GET /build/:runId       the page (sign-in required; redirects to /auth/login)
 *   GET /build/:runId?t=…   the texted link: a 24h watch token from memory, no sign-in (progress only)
 *   GET /build-api/:runId   the run, read from memory with the visitor's session (never a key in the browser)
 *
 * Who can see a run is decided by memory: the person who started it, or anyone with Contributor or
 * higher on the app it builds. Everyone else gets the same 404 as a run that doesn't exist.
 * Once the app is published the page sends the visitor to it.
 */
import express, { type Express, type Request, type Response } from "express";
import { getMemoryServerBaseUrl } from "../../utils/cloudApiClient.js";
import { runtimeFetch } from "./memoryRuntimeClient.js";
import type { DiscoverSessionReader } from "./cloudAppDiscoverPage.js";
import { CARD_CSS, frameHtml } from "../../../resources/mini-app-sdk/papr-card-style.js";
import { BUILD_CSS, BUILD_VIEW_JS } from "../../../resources/mini-app-sdk/papr-build-view.js";

const RUN_ID = /^[a-f0-9]{32}$/;

export async function fetchRun(token: string, runId: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await runtimeFetch(`${getMemoryServerBaseUrl()}/v1/cloud/agent-runs/${runId}`, {
    headers: { accept: "application/json", "X-Session-Token": token },
  }, 15_000);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

/** The texted link's token: memory checks it and returns progress only (never Pen's reply). */
export async function fetchRunWithLink(runId: string, t: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await runtimeFetch(`${getMemoryServerBaseUrl()}/v1/cloud/agent-runs/${runId}/watch?t=${encodeURIComponent(t)}`, {
    headers: { accept: "application/json" },
  }, 15_000);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

const LINK_TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
const linkToken = (req: Request): string => {
  const t = typeof req.query.t === "string" ? req.query.t : "";
  return LINK_TOKEN.test(t) ? t : "";
};

const PAGE_JS = String.raw`
${BUILD_VIEW_JS}
const $ = (id) => document.getElementById(id);
const runId = location.pathname.split("/").pop();
const dark = matchMedia("(prefers-color-scheme: dark)");
const theme = () => { document.documentElement.dataset.theme = dark.matches ? "dark" : "light"; };
theme(); dark.addEventListener?.("change", theme);
let run = null, flipped = false, timer = 0, sawRunning = false, drawn = "", more = false;
const asking = new URLSearchParams(location.search).get("k") === "ask";
const choice = { other: false, answered: "", busy: false, error: "", next: "Pen carries on as soon as you answer." };
function render() {
  // Redraw only when the build moved on, so lines don't re-animate on every check.
  const key = JSON.stringify([run.status, run.progress?.rev, run.progress?.say, run.progress?.doing, choice, flipped, more, run.message]);
  if (key === drawn) { const tab = document.querySelector(".bv-time"); if (tab) tab.textContent = bvElapsed(run); return; }
  drawn = key;
  const app = run.progress?.app || {};
  if (asking) run.kind = "ask";
  const made = !!(app.appId || app.published || app.url);
  document.title = buildTitle(run) + " · Papr";
  $("pc-title").textContent = buildTitle(run);
  bvTile($("pc-tile"), app);
  $("pc-sub").textContent = run.status === "running" ? (asking ? "Pen is working on it in Papr" : "Pen is building it in Papr")
    : run.status === "done" ? (made ? "Built by Pen" : asking ? "Answered by Pen" : "From Pen")
    : run.status === "needs_input" ? (choice.answered ? "Sent to Pen" : "Pick one to keep going") : "Papr build";
  const acts = [];
  if (run.status === "done") {
    // "Ready" only when Pen made an app. Otherwise Pen's answer (a texted link never carries it: say where to read it).
    $("pc-body").innerHTML = flipped ? renderBuild(run, { receipt: true })
      : made ? '<p class="pc-flag"><b>' + bvEsc(app.title || "Your app") + "</b> is ready." + (app.url && sawRunning ? " Opening it…" : "") + "</p>"
      : '<div class="bv">' + (bvAnswer(run.message, more) || '<p class="pc-mu">Pen finished. Its answer is in the chat where you asked.</p>') + "</div>";
    if ((run.progress?.items || []).length) acts.push('<button class="pc-link" id="flip">' + (flipped ? "Back" : made ? "How Pen built it" : "How Pen did it") + "</button>");
    if (app.url) acts.push('<a class="pc-open pc-solid" href="' + bvEsc(app.url) + '">Open in ' + bvEsc(app.title || "Papr") + "</a>");
  } else {
    $("pc-body").innerHTML = renderBuild(run, { limit: 5, choose: choice });
    $("pc-note").textContent = run.status === "running" ? "You can close this page. Pen keeps going and lets you know when it's done." : "";
  }
  $("pc-act").innerHTML = acts.join("");
  bvFit($("pc-body"));
  $("flip")?.addEventListener("click", () => { flipped = !flipped; render(); });
}
async function poll() {
  clearTimeout(timer);
  try {
    const r = await fetch("/build-api/" + runId + location.search, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (r.status === 401) { location.href = "/auth/login?returnTo=" + encodeURIComponent(location.pathname); return; }
    if (!r.ok) { $("pc-body").innerHTML = '<p class="pc-mu">This build isn\'t here, or you don\'t have access to it. Ask the app\'s owner to make you a Contributor.</p>'; $("pc-title").textContent = "Papr build"; return; }
    run = await r.json();
    render();
    if (run.status === "running") sawRunning = true;
    // Published while you watched: go to the app (not on a page someone opened after the fact).
    if (sawRunning && run.status === "done" && run.progress?.app?.url) setTimeout(() => { if (!flipped) location.href = run.progress.app.url; }, 2500);
  } catch {}
  if (!run || run.status === "running") timer = setTimeout(poll, document.hidden ? 12000 : 2500);
}
async function answer(text) {
  text = String(text || "").trim();
  if (!text || choice.busy || choice.answered) return;
  choice.busy = true; choice.error = ""; render();
  try {
    const r = await fetch("/build-api/" + runId + "/answer" + location.search, { method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ answer: text }) });
    const next = await r.json().catch(() => ({}));
    if (!r.ok || !next.runId) throw new Error(next.error || "Couldn't send that. Try again.");
    choice.answered = text; render();
    // Pen carries on as a new run in the same chat: watch that one here.
    const t = new URL(next.watchUrl || location.href, location.href).searchParams.get("t");
    setTimeout(() => { location.href = "/build/" + next.runId + (t ? "?t=" + encodeURIComponent(t) + (asking ? "&k=ask" : "") : asking ? "?k=ask" : ""); }, 900);
  } catch (e) {
    choice.busy = false; choice.error = e.message || "Couldn't send that. Try again."; render();
  }
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]"); if (!b || !run) return;
  if (b.dataset.act === "more") { more = !more; render(); return; }
  if (run.status !== "needs_input") return;
  if (b.dataset.act === "pick") answer(run.progress?.ask?.options?.[+b.dataset.i]);
  else if (b.dataset.act === "other") { choice.other = true; render(); $("bv-other-in")?.focus(); }
});
document.addEventListener("submit", (e) => {
  if (!e.target.closest(".bv-other")) return;
  e.preventDefault(); answer($("bv-other-in")?.value);
});
setInterval(() => { if (run && run.status === "running") render(); }, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && (!run || run.status === "running")) poll(); });
poll();
`;

const PAGE_CSS = `
body{min-height:100vh;display:grid;place-items:start center;padding:max(24px,6vh) 16px 32px;background:
radial-gradient(1200px 600px at 50% -10%,rgba(1,97,224,.10),transparent 60%),var(--pc-page,#f6f8fc)}
[data-theme=dark] body{--pc-page:#0b0f17}
.pc{width:min(640px,100%)}
.pc-link{border:0;background:none;color:var(--pc-ac);font:inherit;font-size:12px;cursor:pointer;padding:0;margin-right:auto}
a.pc-open{text-decoration:none;display:inline-flex}
.pc-open[hidden]{display:none}
`;

export function buildPageHtml(): string {
  const frame = frameHtml().replace('<p class="pc-mu">Loading…</p>', '<p class="pc-mu">Loading the build…</p>');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Papr build</title>
<style>${CARD_CSS}${BUILD_CSS}${PAGE_CSS}</style></head><body>
${frame}
<script type="module">${PAGE_JS}</script></body></html>`;
}

export function registerBuildRoutes(app: Express, session: DiscoverSessionReader): void {
  const html = buildPageHtml();
  app.get("/build/:runId", (req: Request, res: Response) => {
    const runId = String(req.params.runId ?? "");
    if (!RUN_ID.test(runId)) { res.status(404).send("Not found"); return; }
    if (!session.getSessionToken(req) && !linkToken(req)) {
      res.redirect(302, `/auth/login?returnTo=${encodeURIComponent(`/build/${runId}`)}`);
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "no-referrer"); // keep the link token out of the app's logs
    res.type("html").send(html);
  });
  app.post("/build-api/:runId/answer", express.json({ limit: "8kb" }), async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "private, no-store");
    const runId = String(req.params.runId ?? "");
    const token = session.getSessionToken(req);
    const t = linkToken(req);
    const answer = typeof req.body?.answer === "string" ? req.body.answer.trim().slice(0, 500) : "";
    if (!token && !t) { res.status(401).json({ error: "Sign in to answer Pen" }); return; }
    if (!RUN_ID.test(runId) || !answer) { res.status(400).json({ error: "Pick an answer first" }); return; }
    try {
      const r = await runtimeFetch(`${getMemoryServerBaseUrl()}/v1/cloud/agent-runs/${runId}/answer`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...(token ? { "X-Session-Token": token } : {}) },
        body: JSON.stringify({ answer, ...(t ? { t } : {}) }),
      }, 15_000);
      const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (r.status === 409) { res.status(409).json({ error: "Pen already has an answer for this." }); return; }
      if (!r.ok) { res.status(r.status === 404 ? 404 : 502).json({ error: "Couldn't send that. Try again." }); return; }
      res.json({ runId: body.runId, chatId: body.chatId, status: body.status, watchUrl: body.watchUrl });
    } catch (err) {
      console.warn("[CloudAppHost] build answer:", (err as Error).message.slice(0, 200));
      res.status(502).json({ error: "Couldn't reach Papr. Try again." });
    }
  });
  app.get("/build-api/:runId", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "private, no-store");
    const runId = String(req.params.runId ?? "");
    const token = session.getSessionToken(req);
    const t = linkToken(req);
    if (!token && !t) { res.status(401).json({ error: "Sign in to watch this build" }); return; }
    if (!RUN_ID.test(runId)) { res.status(404).json({ error: "No such build" }); return; }
    try {
      let { status, body } = token ? await fetchRun(token, runId) : { status: 404, body: {} };
      // Signed in as someone else (or not at all): the texted link still works for its 24h.
      if (status !== 200 && t) ({ status, body } = await fetchRunWithLink(runId, t));
      if (status === 401) { res.status(401).json({ error: "Sign in to watch this build" }); return; }
      if (status !== 200) { res.status(404).json({ error: "No such build" }); return; }
      res.json(body);
    } catch (err) {
      console.warn("[CloudAppHost] build:", (err as Error).message.slice(0, 200));
      res.status(502).json({ error: "Couldn't reach Papr. Try again." });
    }
  });
}
