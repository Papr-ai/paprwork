/**
 * The papr_build card: one card for the whole build. While Pen works it shows Pen's own words,
 * what it has made so far, the helper it handed part of the job to, and its questions. When the
 * build is published the same card becomes the app's card: the app's name, "Open", and "Open here"
 * (asks the host to open the app card below). "How Pen built it" flips to the receipt and back.
 *
 * Live updates: the card polls papr_build_status through the host (tools/call), every 3 s while
 * running. Cards make no network calls of their own (connect-src stays empty).
 * Plain JSON-RPC over postMessage (MCP Apps), no SDK, same as the apps card.
 */
import { CARD_CSS, frameHtml } from "../../../resources/mini-app-sdk/papr-card-style.js";
import { BUILD_CSS, BUILD_VIEW_JS } from "../../../resources/mini-app-sdk/papr-build-view.js";

const PROTOCOL = "2026-01-26";
const POLL_MS = 3000;

const CARD_JS = String.raw`
${BUILD_VIEW_JS}
const $ = (id) => document.getElementById(id);
const host = window.parent;
let seq = 1, ctx = {}, run = null, flipped = false, timer = 0;
const choice = { other: false, answered: "" };
const pending = new Map();
const send = (m) => host.postMessage({ jsonrpc: "2.0", ...m }, "*");
const request = (method, params) => new Promise((ok, no) => { const id = "b" + seq++; pending.set(id, { ok, no }); send({ id, method, params }); });
const ask = (text) => request("ui/message", { role: "user", content: [{ type: "text", text }] }).catch(() => {});
const link = (url) => url && request("ui/open-link", { url }).catch(() => {});
function theme(c) {
  ctx = { ...ctx, ...(c || {}) };
  document.documentElement.dataset.theme = ctx.theme === "dark" ? "dark" : "light";
}
function size() {
  const el = document.documentElement;
  send({ method: "ui/notifications/size-changed", params: { width: Math.ceil(el.scrollWidth), height: Math.ceil(el.scrollHeight) } });
}
let drawn = "";
function render() {
  if (!run) return;
  // Redraw only when the build moved on, so Pen's line doesn't re-animate on every check.
  const key = JSON.stringify([run.status, run.progress?.rev, run.progress?.say, run.progress?.doing, choice, flipped]);
  if (key === drawn) { const tab = document.querySelector(".bv-top .tab"); if (tab) tab.textContent = bvElapsed(run); return; }
  drawn = key;
  const app = run.progress?.app || {};
  const done = run.status === "done";
  $("pc-title").textContent = buildTitle(run);
  if (app.title) $("pc-tile").textContent = app.title.trim().charAt(0).toUpperCase();
  $("pc-sub").textContent = done ? (app.published ? "Published · built by Pen" : "Built by Pen")
    : run.status === "running" ? "Pen is building it in Papr" : run.status === "needs_input" ? (choice.answered ? "Sent to Pen" : "Pick one to keep going") : "Papr build";
  const acts = [];
  if (done) {
    $("pc-body").innerHTML = flipped ? renderBuild(run, { receipt: true })
      : '<p class="pc-flag"><b>' + bvEsc(app.title || "Your app") + "</b> is ready.</p>" + (run.message ? '<p class="pc-mu">' + bvEsc(run.message.split("\n")[0].slice(0, 240)) + "</p>" : "");
    if ((run.progress?.items || []).length) acts.push('<button class="pc-link" data-act="flip">' + (flipped ? "Back to the app" : "How Pen built it") + "</button>");
    // Same buttons as the live papr_open_app card: Expand (the app, in this chat) + Open in {app}.
    if (app.title) acts.push('<button class="pc-open pc-solid" data-act="here">Expand</button>');
    if (app.url) acts.push('<button class="pc-open" data-act="open">Open in ' + bvEsc(app.title || "Papr") + "</button>");
  } else {
    $("pc-body").innerHTML = renderBuild(run, { limit: 5, choose: choice });
    if (run.status === "running") $("pc-note").textContent = "Keep chatting. The app shows up here when it's published.";
    if (run.status === "failed") acts.push('<button class="pc-open" data-act="retry">Try again</button>');
  }
  if (done || run.status !== "running") $("pc-note").textContent = "";
  $("pc-act").innerHTML = acts.join("");
  size();
}
async function poll() {
  clearTimeout(timer);
  if (!run || run.status !== "running") return;
  try {
    const r = await request("tools/call", { name: "papr_build_status", arguments: { runId: run.runId } });
    if (r?.structuredContent?.runId) { run = { ...run, ...r.structuredContent }; render(); }
  } catch {}
  if (run.status === "running") timer = setTimeout(poll, document.hidden ? ${POLL_MS} * 4 : ${POLL_MS});
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
setInterval(() => { if (run && run.status === "running") render(); }, 1000);
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]"); if (!b || !run) return;
  const act = b.dataset.act, app = run.progress?.app || {};
  if (act === "flip") { flipped = !flipped; render(); }
  else if (act === "open") link(app.url);
  else if (act === "here") ask("Open " + app.title + " from Papr.");
  else if (act === "retry") ask("Try that Papr build again.");
  else if (act === "pick") answer(run.progress?.ask?.options?.[+b.dataset.i]);
  else if (act === "other") { choice.other = true; render(); $("bv-other-in")?.focus(); }
});
function answer(text) {
  text = String(text || "").trim(); if (!text || choice.answered) return;
  choice.answered = text; render(); ask(text);
}
document.addEventListener("submit", (e) => {
  if (!e.target.closest(".bv-other")) return;
  e.preventDefault(); answer($("bv-other-in")?.value);
});
window.addEventListener("message", (e) => {
  if (e.source !== host) return;
  const m = e.data;
  if (!m || m.jsonrpc !== "2.0") return;
  if (m.id !== undefined && !m.method) {
    const p = pending.get(m.id); if (!p) return; pending.delete(m.id);
    m.error ? p.no(new Error(m.error.message)) : p.ok(m.result ?? {});
    return;
  }
  const params = m.params ?? {};
  if (m.method === "ui/notifications/tool-result") {
    const sc = params.structuredContent ?? {};
    if (sc.runId) { run = { status: "running", ...run, ...sc }; render(); poll(); }
  } else if (m.method === "ui/notifications/host-context-changed") theme(params);
  if (m.id !== undefined && m.method) send({ id: m.id, result: {} });
});
request("ui/initialize", { appInfo: { name: "papr-build", version: "1.0.0" }, appCapabilities: { availableDisplayModes: ["inline"] }, protocolVersion: "${PROTOCOL}" })
  .then((r) => { theme(r.hostContext); send({ method: "ui/notifications/initialized", params: {} }); })
  .catch(() => {});
`;

const EXTRA_CSS = `.pc-link{border:0;background:none;color:var(--pc-ac);font:inherit;font-size:12px;cursor:pointer;padding:0;margin-right:auto}`;

export function renderBuildCardHtml(): string {
  const frame = frameHtml().replace('<p class="pc-mu">Loading…</p>', '<p class="pc-mu">Starting Pen…</p>');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${CARD_CSS}${BUILD_CSS}${EXTRA_CSS}</style></head><body>
${frame}
<script type="module">${CARD_JS}</script></body></html>`;
}
