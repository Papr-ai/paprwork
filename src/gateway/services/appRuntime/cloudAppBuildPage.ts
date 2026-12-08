/**
 * apps.papr.ai/build/{runId}: watch Pen build an app, live (the link Pen SMS texts, and the
 * "watch on the web" link from the papr_build card). Same view as the card (papr-build-view.ts).
 *
 *   GET /build/:runId       the page (sign-in required; redirects to /auth/login)
 *   GET /build/:runId?t=…   the texted link: a 24h watch token from memory, no sign-in (progress only)
 *   GET /build-api/:runId   the run, read from memory with the visitor's session (never a key in the browser)
 *
 * Who can see a run is decided by memory: the person who started it, or anyone with Contributor or
 * higher on the app it builds. Everyone else gets the same 404 as a run that doesn't exist.
 * Once the app is published the page sends the visitor to it.
 */
import type { Express, Request, Response } from "express";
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
let run = null, flipped = false, timer = 0, sawRunning = false;
function render() {
  const app = run.progress?.app || {};
  document.title = buildTitle(run) + " · Papr";
  $("pc-title").textContent = buildTitle(run);
  if (app.title) $("pc-tile").textContent = app.title.trim().charAt(0).toUpperCase();
  $("pc-sub").textContent = run.status === "running" ? "Pen is building it in Papr" : run.status === "done" ? "Built by Pen" : "Papr build";
  const acts = [];
  if (run.status === "done") {
    $("pc-body").innerHTML = flipped ? renderBuild(run, { receipt: true })
      : '<p class="pc-flag"><b>' + bvEsc(app.title || "Your app") + "</b> is ready." + (app.url && sawRunning ? " Opening it…" : "") + "</p>";
    if ((run.progress?.items || []).length) acts.push('<button class="pc-link" id="flip">' + (flipped ? "Back" : "How Pen built it") + "</button>");
    if (app.url) acts.push('<a class="pc-open pc-solid" href="' + bvEsc(app.url) + '">Open in ' + bvEsc(app.title || "Papr") + "</a>");
  } else {
    $("pc-body").innerHTML = renderBuild(run, { limit: 0 });
    $("pc-note").textContent = run.status === "running" ? "You can close this page. Pen keeps going and texts you when it's done." : run.status === "needs_input" ? "Answer Pen where you asked for this, in your own words if none of these fit." : "";
  }
  $("pc-act").innerHTML = acts.join("");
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
