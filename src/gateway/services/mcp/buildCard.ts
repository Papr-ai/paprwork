/**
 * The papr_build_app card: one card for the whole build. While Pen works it shows Pen's own words,
 * what it has made so far, the helper it handed part of the job to, and its questions. When the
 * build is published the same card becomes the app's card: the app's name, "Open in {app}", and
 * "Expand", which opens the whole app right here, fullscreen when the host allows it (same as the
 * live papr_open_app card). It never posts a chat message: a click is not something the user said. "How Pen built it" flips to the receipt and back.
 *
 * Live updates: the card polls papr_build_card_status (app-only) through the host (tools/call), every 3 s while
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
let seq = 1, ctx = {}, run = null, flipped = false, timer = 0, full = null, more = false;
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
  if (full) return; // fullscreen: the app frame fills the view
  const el = document.documentElement;
  send({ method: "ui/notifications/size-changed", params: { width: Math.ceil(el.scrollWidth), height: Math.ceil(el.scrollHeight) } });
}
let drawn = "";
function render() {
  if (!run) return;
  // Redraw only when the build moved on, so Pen's line doesn't re-animate on every check.
  const key = JSON.stringify([run.status, run.progress?.rev, run.progress?.say, run.progress?.doing, choice, flipped, more, run.message]);
  if (key === drawn) { const tab = document.querySelector(".bv-time"); if (tab) tab.textContent = bvElapsed(run); return; }
  drawn = key;
  const app = refOf(run.progress?.app || {});
  const done = run.status === "done";
  $("pc-title").textContent = buildTitle(run);
  bvTile($("pc-tile"), app);
  // Stopped by the person: say so, never "Built by Pen" for a build that didn't finish.
  const halted = done && run.stopped && !app.published;
  const made = !!(app.appId || app.published), asking = run.kind === "ask";
  $("pc-sub").textContent = halted ? "Stopped" : done ? (app.published ? "Published · built by Pen" : made ? "Built by Pen" : asking ? "Answered by Pen" : "From Pen")
    : run.status === "running" ? (asking ? "Pen is working on it in Papr" : "Pen is building it in Papr") : run.status === "needs_input" ? (choice.answered ? "Sent to Pen" : "Pick one to keep going") : "Papr build";
  const acts = [];
  if (halted) {
    $("pc-body").innerHTML = '<p class="pc-mu">You stopped Pen. Nothing more will change.</p>';
    if ((run.progress?.items || []).length) acts.push('<button class="pc-link" data-act="flip">' + (flipped ? "Back" : "What Pen made before stopping") + "</button>");
    if (flipped) $("pc-body").innerHTML = renderBuild(run, { receipt: true });
    acts.push('<button class="pc-open" data-act="retry">Start again</button>');
  } else if (done) {
    // An app: "ready", Pen's one line, the app live. No app (Ask Pen, or a build that answered instead): Pen's whole answer.
    $("pc-body").innerHTML = flipped ? renderBuild(run, { receipt: true })
      : made ? '<p class="pc-flag"><b>' + bvEsc(app.title || "Your app") + "</b> is ready.</p>" +
          (plain(run.message, made) ? '<p class="pc-mu">' + bvEsc(plain(run.message, made)) + "</p>" : "") +
          (appHtml !== "" ? '<div class="pc-prev" id="pc-prev"></div>' : "")
      : '<div class="bv">' + (bvAnswer(run.message, more) || '<p class="pc-mu">Pen finished.</p>') + "</div>";
    if ((run.progress?.items || []).length) acts.push('<button class="pc-link" data-act="flip">' + (flipped ? (made ? "Back to the app" : "Back to the answer") : made ? "How Pen built it" : "How Pen did it") + "</button>");
    // Same buttons as the live papr_open_app card: Expand (the app, in this chat) + Open in {app}.
    if (app.title) acts.push('<button class="pc-open pc-solid" data-act="here">Expand</button>');
    if (app.url) acts.push('<button class="pc-open" data-act="open">Open in ' + bvEsc(app.title || "Papr") + "</button>");
  } else {
    $("pc-body").innerHTML = renderBuild(run, { limit: 5, choose: choice });
    if (run.status === "running") $("pc-note").textContent = asking ? "Keep chatting. Pen's answer shows up here when it's ready." : "Keep chatting. The app shows up here when it's published.";
    if (run.status === "failed") acts.push('<button class="pc-open" data-act="retry">Try again</button>');
  }
  if (done || run.status !== "running") $("pc-note").textContent = "";
  $("pc-act").innerHTML = acts.join("");
  bvFit($("pc-body"));
  size();
  if (done && !halted && !flipped && (app.appId || app.published)) showPreview(app); else { unmount(preview); preview = null; }
}
/** Pen's one line under a finished app: no markdown, no sentence that's just its link. */
function plain(msg, made) {
  let t = String(msg || "").split("\n\n")[0].replace(/\*\*|__|\u0060/g, "");
  if (made) t = t.split(/(?<=[.!?])\s+/).filter((x) => !/https?:\/\//.test(x)).join(" ");
  return t.trim().slice(0, 400);
}
async function poll() {
  clearTimeout(timer);
  if (!run || run.status !== "running") return;
  try {
    const r = await request("tools/call", { name: "papr_build_card_status", arguments: { runId: run.runId } });
    if (r?.structuredContent?.runId) { run = { ...run, ...r.structuredContent }; render(); }
  } catch {}
  if (run.status === "running") timer = setTimeout(poll, document.hidden ? ${POLL_MS} * 4 : ${POLL_MS});
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });
setInterval(() => { if (run && run.status === "running") render(); }, 1000);
document.addEventListener("click", (e) => {
  // Links in Pen's answer: the card's sandbox can't open tabs itself, so ask the host to.
  const a = e.target.closest(".bv-md a[href]"); if (a) { e.preventDefault(); link(a.href); return; }
  const b = e.target.closest("[data-act]"); if (!b || !run) return;
  const act = b.dataset.act, app = refOf(run.progress?.app || {});
  if (act === "flip") { flipped = !flipped; render(); }
  else if (act === "more") { more = !more; render(); }
  else if (act === "open") link(app.url);
  else if (act === "here") expand(app, b);
  else if (act === "retry") ask("Try that Papr build again.");
  else if (act === "pick") answer(run.progress?.ask?.options?.[+b.dataset.i]);
  else if (act === "other") { choice.other = true; render(); $("bv-other-in")?.focus(); }
});
/** Older runs only carry the app's URL: its path is /{namespaceId}/{slug}/. */
function refOf(app) {
  if (app.namespaceId && app.slug) return app;
  try { const p = new URL(app.url).pathname.split("/").filter(Boolean); if (p.length >= 2) return { ...app, namespaceId: p[0], slug: p[1] }; } catch {}
  return app;
}
/** dist/cards/app.html, fetched once. "" when the app has none (or it can't be read). */
let appHtml = null, preview = null;
async function loadApp(app) {
  if (appHtml !== null) return appHtml;
  if (!app.namespaceId || !app.slug) return (appHtml = "");
  try { appHtml = (await request("tools/call", { name: "papr_card_html", arguments: { namespaceId: app.namespaceId, slug: app.slug, view: "app" } }))?.structuredContent?.html || ""; } catch { appHtml = ""; }
  return appHtml;
}
/** Runs the app in a frame and answers it as its host. Used for the in-card preview and for Expand. */
function mount(app, html, parent, cls, mode) {
  const f = document.createElement("iframe");
  f.className = cls; f.title = app.title || app.slug;
  f.setAttribute("sandbox", "allow-scripts allow-forms allow-popups");
  const toApp = (m) => f.contentWindow && f.contentWindow.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const result = { content: [{ type: "text", text: app.title || "" }], structuredContent: { namespaceId: app.namespaceId, slug: app.slug, title: app.title } };
  const onMsg = async (e) => {
    if (e.source !== f.contentWindow) return;
    const m = e.data; if (!m || m.jsonrpc !== "2.0" || !m.method) return;
    const reply = (r, err) => m.id !== undefined && toApp(err ? { id: m.id, error: { code: -32000, message: String(err) } } : { id: m.id, result: r ?? {} });
    switch (m.method) {
      case "ui/initialize": reply({ protocolVersion: m.params?.protocolVersion || "${PROTOCOL}", hostInfo: { name: "papr", version: "1" }, hostCapabilities: { openLinks: {}, serverTools: {} }, hostContext: { ...ctx, displayMode: mode } }); return;
      case "ui/notifications/initialized": toApp({ method: "ui/notifications/tool-input", params: { arguments: {} } }); toApp({ method: "ui/notifications/tool-result", params: result }); return;
      case "ui/request-display-mode": reply({ mode }); return;
      case "ui/notifications/size-changed": return;
      default:
        if (m.method === "tools/call" && !ownApp(m.params, app)) { reply(null, "Not available here"); return; }
        if (m.id === undefined) { send({ method: m.method, params: m.params }); return; }
        try { reply(await request(m.method, m.params)); } catch (err) { reply(null, err?.message || err); }
    }
  };
  window.addEventListener("message", onMsg);
  f.srcdoc = html;
  parent.append(f);
  return { frame: f, onMsg, toApp };
}
/** A nested app may only call tools for itself: any namespaceId/slug it sends must be its own. */
function ownApp(params, app) {
  const a = (params && params.arguments) || {};
  return (a.namespaceId === undefined || a.namespaceId === app.namespaceId) && (a.slug === undefined || a.slug === app.slug);
}
function unmount(m) { if (!m) return; window.removeEventListener("message", m.onMsg); m.frame.remove(); }
/** The finished card shows the app itself, live, under its name. */
async function showPreview(app) {
  unmount(preview); preview = null;
  const html = await loadApp(app);
  const box = $("pc-prev");
  if (!html || !box || full || flipped) { if (box && !html) box.remove(); size(); return; }
  preview = mount(app, html, box, "pc-preview", "inline");
  size();
}
/** The whole app (dist/cards/app.html) inside this card, fullscreen when the host allows it. */
async function expand(app, btn) {
  if (full) return;
  btn.disabled = true; btn.textContent = "Opening…";
  let mode = "inline";
  try { mode = (await request("ui/request-display-mode", { mode: "fullscreen" }))?.mode || "inline"; } catch {}
  const html = await loadApp(app);
  btn.disabled = false; btn.textContent = "Expand";
  if (!html) {
    // No full app view: never open a link from here (Open in {app} does that).
    request("ui/request-display-mode", { mode: "inline" }).catch(() => {});
    $("pc-note").textContent = "The full app isn't available here. Use Open in " + (app.title || "Papr") + ".";
    size(); return;
  }
  unmount(preview); preview = null; // one copy of the app at a time
  const back = document.createElement("button");
  back.className = "pc-back"; back.textContent = "Back to card"; back.onclick = collapse;
  const bar = document.createElement("div");
  bar.className = "pc-bar"; bar.append(document.createElement("span"), back);
  document.body.append(bar);
  full = { ...mount(app, html, document.body, "pc-app", "fullscreen"), bar };
  document.body.classList.add("pc-full");
  document.body.classList.toggle("pc-inline", mode !== "fullscreen");
}
function collapse() {
  if (!full) return;
  unmount(full); full.bar.remove(); full = null;
  document.body.classList.remove("pc-full", "pc-inline");
  request("ui/request-display-mode", { mode: "inline" }).catch(() => {});
  drawn = ""; render(); // brings the preview back
}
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
  } else if (m.method === "ui/notifications/host-context-changed") {
    theme(params);
    // The host left fullscreen (Esc / its own close): back to the card.
    if (full && params.displayMode === "inline" && !document.body.classList.contains("pc-inline")) collapse();
    full?.toApp({ method: m.method, params });
  }
  if (m.id !== undefined && m.method) send({ id: m.id, result: {} });
});
request("ui/initialize", { appInfo: { name: "papr-build", version: "1.0.0" }, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] }, protocolVersion: "${PROTOCOL}" })
  .then((r) => { theme(r.hostContext); send({ method: "ui/notifications/initialized", params: {} }); })
  .catch(() => {});
`;

const EXTRA_CSS = `.pc-prev{margin-top:12px;border:1px solid var(--pc-bd);border-radius:14px;overflow:hidden}.pc-preview{display:block;width:100%;height:440px;border:0;background:transparent}.pc-link{border:0;background:none;color:var(--pc-ac);font:inherit;font-size:12px;cursor:pointer;padding:0;margin-right:auto}`;

export function renderBuildCardHtml(): string {
  const frame = frameHtml().replace('<p class="pc-mu">Loading…</p>', '<p class="pc-mu">Getting ready…</p>');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${CARD_CSS}${BUILD_CSS}${EXTRA_CSS}</style></head><body>
${frame}
<script type="module">${CARD_JS}</script></body></html>`;
}
