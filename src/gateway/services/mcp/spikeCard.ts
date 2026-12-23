/**
 * The papr_open_app card. Two jobs:
 *
 *   1. The app has its own published card (dist/cards/{view}.html): show THAT card, so an app
 *      looks the same whether Claude reached it through its own tool or through papr_open_app.
 *      The app card runs in a nested frame; this page is its host. It answers ui/initialize
 *      itself, hands over the app's tool result, and relays every other request to Claude.
 *   2. No card: the Prototyper "Claude × Papr" frame (papr-card-style.ts) with the app's summary,
 *      a few things to ask, and "Open in {App}".
 *
 * Plain JSON-RPC over postMessage (MCP Apps), no SDK: this page must own the host session to relay it.
 */
import { CARD_CSS, frameHtml } from "../../../resources/mini-app-sdk/papr-card-style.js";

const PROTOCOL = "2026-01-26";

/** Kept for the ext-apps inline-bundle test; app cards are built by cardBuild. */
export function inlineExtAppsBundle(src: string): string {
  const m = /export\s*\{([^}]*)\}\s*;?\s*$/.exec(src);
  if (!m) throw new Error("ext-apps bundle: export list not found");
  const pairs = m[1].split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
    const [local, exported] = s.split(/\s+as\s+/);
    return `${JSON.stringify(exported ?? local)}:${local}`;
  });
  return `${src.slice(0, m.index)}\nglobalThis.McpApps={${pairs.join(",")}};\n`;
}

const CARD_JS = String.raw`
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const host = window.parent;
let seq = 1, ctx = {}, nest = null;
// Auto-refresh: reload the nested app when Claude changed its data (papr_app_version moves)
// or when the card comes back into view after a while. ↻ stays as the manual fallback.
let watch = null;
function watchApp(sc) {
  unwatch();
  const ref = { namespaceId: sc.namespaceId, slug: sc.slug };
  const w = (watch = { v: null, hiddenAt: 0, timer: 0, busy: false, delay: 15000 });
  w.check = async () => {
    if (watch !== w || w.busy || document.hidden || !nest) return;
    clearTimeout(w.timer);
    w.busy = true;
    try {
      const v = (await request("tools/call", { name: "papr_app_version", arguments: ref }))?.structuredContent?.version;
      // A reply that lands while hidden is not a displayed version. Compare on resume.
      if (watch !== w || document.hidden || v == null) return;
      const changed = w.v !== null && v !== w.v;
      if (changed) nest?.reload();
      w.delay = changed || w.v === null ? 15000 : Math.min(w.delay * 2, 120000);
      w.v = v;
    } catch { w.delay = Math.min(w.delay * 2, 120000); }
    finally {
      w.busy = false;
      if (watch === w && !document.hidden && nest) w.timer = setTimeout(w.check, w.delay);
    }
  };
  w.check();
}
function unwatch() { if (watch) { clearTimeout(watch.timer); watch = null; } }
document.addEventListener("visibilitychange", () => {
  if (!watch) return;
  if (document.hidden) { clearTimeout(watch.timer); watch.hiddenAt = Date.now(); return; }
  if (watch.hiddenAt && Date.now() - watch.hiddenAt > 30000) {
    watch.v = null; // already reloading: the next check sets the baseline
    nest?.reload();
  }
  watch.hiddenAt = 0;
  watch.check();
});
const pending = new Map();
const send = (m) => host.postMessage({ jsonrpc: "2.0", ...m }, "*");
const request = (method, params) => new Promise((ok, no) => { const id = "c" + seq++; pending.set(id, { ok, no }); send({ id, method, params }); });

function theme(c) {
  ctx = { ...ctx, ...(c || {}) };
  document.documentElement.dataset.theme = ctx.theme === "dark" ? "dark" : "light";
  // Space the host's own chrome covers (Claude mobile's fullscreen header): keep our bar below it.
  const top = Number(ctx.safeAreaInsets?.top) || 0;
  document.documentElement.style.setProperty("--pc-safe-top", Math.max(0, Math.min(200, top)) + "px");
  if (ctx.styles?.variables?.["--font-sans"]) document.documentElement.style.setProperty("--font-sans", ctx.styles.variables["--font-sans"]);
}
function size() {
  const el = document.documentElement;
  send({ method: "ui/notifications/size-changed", params: { width: Math.ceil(el.scrollWidth), height: Math.ceil(el.scrollHeight) } });
}

/** Generic frame: summary, things to ask, Open in {App}. */
function generic(sc, text) {
  if (!sc.slug) { $("pc-body").innerHTML = '<p class="pc-err">' + esc(text || "This Papr app couldn't be opened.") + "</p>"; return; }
  const title = sc.title || sc.slug;
  if (sc.icon && /^\s*<svg[\s>]/i.test(sc.icon)) $("pc-tile").innerHTML = '<img alt="" src="data:image/svg+xml;charset=utf-8,' + encodeURIComponent(sc.icon) + '">';
  else $("pc-tile").textContent = title.trim().slice(0, 1).toUpperCase();
  $("pc-title").textContent = title;
  $("pc-sub").textContent = sc.publisher ? "by " + sc.publisher : "Your Papr app";
  const asks = (sc.examples || []).slice(0, 3);
  $("pc-body").innerHTML = '<p class="pc-flag"><b>' + esc(title) + ".</b> " + esc(sc.summary || "Ready in Papr.") + "</p>"
    + (asks.length ? '<div class="pc-chips"><small>Try asking</small>' + asks.map((a, i) => '<button class="pc-chip" data-i="' + i + '">' + esc(a) + "</button>").join("") + "</div>" : "");
  document.querySelectorAll(".pc-chip").forEach((b) => b.onclick = () => request("ui/message", { role: "user", content: [{ type: "text", text: asks[Number(b.dataset.i)] }] }).catch(() => {}));
  const open = $("pc-open");
  open.textContent = "Open in " + title;
  open.hidden = false;
  open.classList.add("pc-solid");
  open.disabled = !sc.openUrl;
  open.onclick = () => request("ui/open-link", { url: sc.openUrl }).catch(() => {});
  const exp = $("pc-exp");
  exp.hidden = !sc.fullApp;
  if (sc.fullApp) {
    open.classList.remove("pc-solid");
    exp.classList.add("pc-solid");
    exp.onclick = () => expand(sc, text);
  }
}

/** The whole app (dist/cards/app.html), fullscreen when the host allows it. */
async function expand(sc, text) {
  const exp = $("pc-exp");
  exp.disabled = true; exp.textContent = "Opening…";
  let mode = "inline";
  try { mode = (await request("ui/request-display-mode", { mode: "fullscreen" }))?.mode || "inline"; } catch {}
  const ok = await nested({ ...sc, card: { view: "app", result: { namespaceId: sc.namespaceId, slug: sc.slug, title: sc.title } } }, text, { full: true, inline: mode !== "fullscreen" });
  exp.disabled = false; exp.textContent = "Expand";
  if (!ok) { $("pc-note").textContent = "The full app isn't available here."; request("ui/request-display-mode", { mode: "inline" }).catch(() => {}); return; }
  const back = document.createElement("button");
  back.className = "pc-back"; back.textContent = "Back to card";
  back.onclick = () => collapse(sc, text);
  const re = document.createElement("button");
  re.className = "pc-back pc-refresh"; re.textContent = "↻"; re.title = "Refresh"; re.setAttribute("aria-label", "Refresh");
  re.onclick = () => nest?.reload();
  const bar = document.createElement("div");
  bar.className = "pc-bar"; bar.append(re, back);
  document.body.append(bar);
}
function collapse(sc, text) {
  nest?.frame.remove(); nest = null; unwatch();
  document.querySelectorAll(".pc-bar,.pc-back").forEach((b) => b.remove());
  document.body.classList.remove("is-nested", "pc-full", "pc-inline");
  request("ui/request-display-mode", { mode: "inline" }).catch(() => {});
  generic(sc, text); size();
}

/** The app's own card, hosted here. Falls back to the generic frame if it doesn't start. */
/** A nested app may only call tools for itself: any namespaceId/slug it sends must be its own. */
function ownApp(params, app) {
  const a = (params && params.arguments) || {};
  return (a.namespaceId === undefined || a.namespaceId === app.namespaceId) && (a.slug === undefined || a.slug === app.slug);
}
async function nested(sc, text, opt = {}) {
  let html = "";
  try { html = (await request("tools/call", { name: "papr_card_html", arguments: { namespaceId: sc.namespaceId, slug: sc.slug, view: sc.card.view } }))?.structuredContent?.html || ""; } catch {}
  if (!html) { if (!opt.full) generic(sc, text); return false; }
  const f = document.createElement("iframe");
  f.className = opt.full ? "pc-app" : "pc-nest"; f.title = sc.title || sc.slug;
  if (opt.full) { f.setAttribute("sandbox", "allow-scripts allow-forms allow-popups"); document.body.classList.add("pc-full"); document.body.classList.toggle("pc-inline", !!opt.inline); }
  else f.style.height = "0px";
  const toNest = (m) => f.contentWindow && f.contentWindow.postMessage({ jsonrpc: "2.0", ...m }, "*");
  const result = { content: [{ type: "text", text: text || "" }], structuredContent: sc.card.result };
  let started = false;
  // Reloading the same srcdoc restarts the app; it asks for ui/initialize again and gets fresh data.
  nest = { frame: f, toNest, reload: () => { started = false; f.srcdoc = html + "<!-- " + Date.now() + " -->"; } };
  window.addEventListener("message", async (e) => {
    if (e.source !== f.contentWindow) return;
    const m = e.data;
    if (!m || m.jsonrpc !== "2.0" || !m.method) return;
    const reply = (r, err) => m.id !== undefined && toNest(err ? { id: m.id, error: { code: -32000, message: String(err) } } : { id: m.id, result: r ?? {} });
    switch (m.method) {
      case "ui/initialize": started = true; reply({ protocolVersion: m.params?.protocolVersion || "${PROTOCOL}", hostInfo: { name: "papr", version: "1" }, hostCapabilities: { openLinks: {}, serverTools: {} }, hostContext: ctx }); return;
      case "ui/notifications/initialized": toNest({ method: "ui/notifications/tool-input", params: { arguments: {} } }); toNest({ method: "ui/notifications/tool-result", params: result }); return;
      case "ui/request-display-mode": reply({ mode: opt.full ? "fullscreen" : "inline" }); return;
      case "ui/notifications/size-changed": if (opt.full) return; f.style.height = Math.ceil(m.params?.height || 0) + "px"; size(); return;
      default:
        if (m.method === "tools/call" && !ownApp(m.params, sc)) { reply(null, "Not available here"); return; }
        if (m.id === undefined) { send({ method: m.method, params: m.params }); return; }
        try { reply(await request(m.method, m.params)); } catch (err) { reply(null, err?.message || err); }
    }
  });
  document.body.classList.add("is-nested");
  f.srcdoc = html;
  watchApp(sc);
  document.body.appendChild(f);
  setTimeout(() => { if (!started) { f.remove(); nest = null; unwatch(); document.body.classList.remove("is-nested", "pc-full", "pc-inline"); document.querySelectorAll(".pc-bar,.pc-back").forEach((b) => b.remove()); generic(sc, text); size(); } }, opt.full ? 15000 : 6000);
  return true;
}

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
    const sc = params.structuredContent ?? {}, text = params.content?.[0]?.text;
    sc.card?.view && sc.card?.result ? nested(sc, text) : generic(sc, text);
  } else if (m.method === "ui/notifications/host-context-changed") {
    theme(params);
    if (params.displayMode === "inline" && document.body.classList.contains("pc-full") && !document.body.classList.contains("pc-inline")) document.querySelector(".pc-back:not(.pc-refresh)")?.click();
    nest?.toNest({ method: m.method, params });
  } else if (m.method === "ui/resource-teardown") { unwatch(); nest?.toNest({ id: "t" + seq++, method: m.method, params }); }
  if (m.id !== undefined && m.method) send({ id: m.id, result: {} });
});

new ResizeObserver(size).observe(document.documentElement);
request("ui/initialize", { appInfo: { name: "papr-open-app", version: "2.0.0" }, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] }, protocolVersion: "${PROTOCOL}" })
  .then((r) => { theme(r.hostContext); send({ method: "ui/notifications/initialized", params: {} }); })
  .catch(() => {});
`;

export function renderSpikeCardHtml(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${CARD_CSS}
body.is-nested{padding:0}body.is-nested>.pc{display:none}</style></head><body>
${frameHtml()}
<script type="module">${CARD_JS}</script></body></html>`;
}
