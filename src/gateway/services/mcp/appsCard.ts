/**
 * The "Your apps" card: papr_list_apps and papr_discover_apps render here.
 *
 *   mine      every app the user can open (theirs + their team's), newest first. One row =
 *             icon, name, who it's from, one line, when. Open is the only button.
 *   discover  Community picks they don't have yet, ranked by how many teams use them, with
 *             one row of category chips. Browse, never type. Get opens the app's page.
 *
 * Both views live in one card: "Discover" in the footer calls papr_discover_apps and swaps the
 * body in place; "Your apps" swaps back. Opening an app asks Claude (ui/message), so the app's
 * own card tool runs exactly as if the user had typed it.
 *
 * Plain JSON-RPC over postMessage (MCP Apps), no SDK, same as the open-app card.
 */
import { CARD_CSS, frameHtml } from "../../../resources/mini-app-sdk/papr-card-style.js";

const PROTOCOL = "2026-01-26";

/** Papr Work's Discover / Community glyph (ui/utils/shareAudienceGlyphs.ts "public"), so Discover looks the same everywhere. */
export const GLOBE_PATH = "M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM1.5 8h13M8 1.5c1.7 1.8 2.6 4.1 2.6 6.5S9.7 12.7 8 14.5c-1.7-1.8-2.6-4.1-2.6-6.5S6.3 3.3 8 1.5Z";
export const GLOBE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="#0161e0" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="${GLOBE_PATH}"/></svg>`;

export const GRID_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#0161e0" stroke-width="1.8" stroke-linejoin="round"><rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/></svg>';

const APPS_CSS = String.raw`
.ap-head{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px;color:var(--pc-mu)}
.ap-head b{color:var(--pc-fg);font-weight:600}
.ap-seg{display:inline-flex;padding:2px;border-radius:999px;background:var(--pc-soft);border:1px solid var(--pc-bd);flex-wrap:wrap}
.ap-seg button{all:unset;cursor:pointer;font-size:12px;font-weight:500;padding:4px 11px;border-radius:999px;color:var(--pc-mu)}
.ap-seg button.on{background:var(--pc-glass);color:var(--pc-fg);box-shadow:0 1px 3px rgba(0,0,0,.1)}
.ap-seg button:focus-visible,.ap-open:focus-visible,.ap-more:focus-visible{outline:2px solid var(--pc-ac);outline-offset:2px}
.ap-list{list-style:none;margin:-4px -8px;padding:0;display:grid}
.ap-row{display:flex;align-items:center;gap:12px;padding:9px 8px;border-radius:12px}
.ap-row+.ap-row{box-shadow:0 -1px 0 var(--pc-bd)}
.ap-row:hover{background:var(--pc-soft)}
.ap-tile{width:36px;height:36px;flex:none;border-radius:23%;display:grid;place-items:center;font:700 15px/1 inherit;color:var(--pc-ac);
background:linear-gradient(160deg,#fff 0%,#eef3fa 100%);box-shadow:inset 0 1px 0 #fff,0 0 0 1px rgba(1,60,140,.1),0 3px 10px rgba(1,50,120,.1)}
[data-theme=dark] .ap-tile{background:linear-gradient(160deg,#2a3140,#1b2130);box-shadow:inset 0 1px 0 rgba(255,255,255,.1),0 0 0 1px rgba(255,255,255,.08)}
[data-theme=dark] .ap-tile img{filter:invert(1)}
.ap-tile img{width:58%;height:58%}
.ap-t{display:grid;gap:3px;min-width:0;flex:1}
.ap-nm{display:flex;align-items:baseline;gap:8px;min-width:0}
.ap-nm b{font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ap-by{flex:none;font-size:12px;color:var(--pc-mu)}
.ap-tag{flex:none;font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;color:var(--pc-ac);background:var(--pc-ac-bg)}
.ap-line{display:flex;align-items:baseline;gap:7px;min-width:0;font-size:13px}
.ap-txt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--pc-fg)}
.ap-line time,.ap-line small{flex:none;font-size:12px;color:var(--pc-mu)}
.ap-open{all:unset;cursor:pointer;flex:none;white-space:nowrap;min-width:52px;text-align:center;padding:5px 12px;border-radius:999px;
font-size:13px;font-weight:700;color:var(--pc-ac);background:var(--pc-soft);border:1px solid var(--pc-bd)}
.ap-open:hover{background:var(--pc-ac-bg)}.ap-open:active{transform:scale(.95)}
.ap-more{all:unset;cursor:pointer;justify-self:start;font-size:12px;color:var(--pc-mu)}.ap-more:hover{color:var(--pc-fg)}
#pc-open svg{vertical-align:-2px;margin-right:6px}
.ap-empty{margin:0;color:var(--pc-mu);font-size:14px;line-height:1.55}
@media (max-width:420px){.ap-head{flex-direction:column;align-items:flex-start}}
`;

const CARD_JS = String.raw`
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const host = window.parent;
let seq = 1, ctx = {};
const st = { view: "mine", mine: null, discover: null, filter: "all", cat: "all", more: false, loading: false };
const pending = new Map();
const send = (m) => host.postMessage({ jsonrpc: "2.0", ...m }, "*");
const request = (method, params) => new Promise((ok, no) => { const id = "c" + seq++; pending.set(id, { ok, no }); send({ id, method, params }); });
const ask = (text) => request("ui/message", { role: "user", content: [{ type: "text", text }] }).catch(() => {});
const link = (url) => url && request("ui/open-link", { url }).catch(() => {});

function theme(c) {
  ctx = { ...ctx, ...(c || {}) };
  document.documentElement.dataset.theme = ctx.theme === "dark" ? "dark" : "light";
  if (ctx.styles?.variables?.["--font-sans"]) document.documentElement.style.setProperty("--font-sans", ctx.styles.variables["--font-sans"]);
}
function size() {
  const el = document.documentElement;
  send({ method: "ui/notifications/size-changed", params: { width: Math.ceil(el.scrollWidth), height: Math.ceil(el.scrollHeight) } });
}
function ago(iso) {
  const t = Date.parse(iso || ""); if (!t) return "";
  const d = Math.max(0, Date.now() - t), h = d / 36e5;
  if (h < 1) return "now"; if (h < 24) return Math.floor(h) + "h"; if (h < 24 * 7) return Math.floor(h / 24) + "d";
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
const num = (n) => (n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, "") + "k" : String(n || 0));
const tile = (a) => '<span class="ap-tile">' + (a.icon && /^\s*<svg[\s>]/i.test(a.icon)
  ? '<img alt="" src="data:image/svg+xml;charset=utf-8,' + encodeURIComponent(/xmlns=/.test(a.icon) ? a.icon : a.icon.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"')) + '">' : esc((a.title || "?").trim().slice(0, 1).toUpperCase())) + "</span>";
const seg = (act, cur, opts) => '<nav class="ap-seg">' + opts.map(([v, l]) =>
  '<button data-' + act + '="' + esc(v) + '" class="' + (cur === v ? "on" : "") + '" aria-pressed="' + (cur === v) + '">' + esc(l) + "</button>").join("") + "</nav>";

const TILE = { mine: ${JSON.stringify(GRID_ICON)}, discover: ${JSON.stringify(GLOBE_ICON)} };
const GLOBE_INLINE = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${GLOBE_PATH}"/></svg>';
function head(title, sub) {
  $("pc-title").textContent = title; $("pc-sub").textContent = sub;
  const img = document.querySelector("#pc-tile img");
  if (img) img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(TILE[st.view === "discover" ? "discover" : "mine"]);
}

function mine() {
  const all = st.mine?.apps || [];
  const team = all.filter((a) => a.owner === "team").length;
  head("Your apps", all.length ? all.length + (all.length === 1 ? " app" : " apps") + (team ? " · " + team + " from your team" : "") : "Papr");
  if (!all.length) {
    $("pc-body").innerHTML = '<p class="ap-empty">' + esc(st.mine?.note || "No Papr apps yet.") + "</p>";
    return foot("Discover apps", "discover");
  }
  const list = all.filter((a) => st.filter === "all" || a.owner === st.filter);
  const filters = team && team < all.length ? seg("filter", st.filter, [["all", "All"], ["me", "Mine"], ["team", "Team"]]) : "";
  const rows = list.map((a, i) => '<li class="ap-row"><span>' + tile(a) + '</span><span class="ap-t"><span class="ap-nm"><b>' + esc(a.title) + "</b>"
    + '<span class="ap-by">' + esc(a.owner === "me" ? "You" : a.by || "Team") + "</span></span>"
    + '<span class="ap-line"><span class="ap-txt">' + esc(a.summary || "Ready in Papr") + "</span>" + (a.updatedAt ? "<time>" + ago(a.updatedAt) + "</time>" : "") + "</span></span>"
    + '<button class="ap-open" data-open="' + i + '" aria-label="Open ' + esc(a.title) + '">Open</button></li>').join("");
  $("pc-body").innerHTML = '<div class="ap-head"><span><b>' + list.length + "</b> " + (st.filter === "team" ? "shared with you" : st.filter === "me" ? "built by you" : "you can open") + "</span>" + filters + "</div>"
    + '<ul class="ap-list">' + rows + "</ul>";
  document.querySelectorAll("[data-filter]").forEach((b) => b.onclick = () => { st.filter = b.dataset.filter; render(); });
  document.querySelectorAll("[data-open]").forEach((b) => b.onclick = () => {
    const a = list[Number(b.dataset.open)];
    a.hasCard ? ask("Open " + a.title + " from Papr.") : link(a.url);
  });
  foot("Discover apps", "discover");
}

function discover() {
  const d = st.discover;
  head("Discover", "Papr Community");
  if (st.loading || !d) { $("pc-body").innerHTML = '<p class="ap-empty">Finding apps for you…</p>'; return foot("Your apps", "mine"); }
  if (d.error || !d.apps?.length) { $("pc-body").innerHTML = '<p class="ap-empty">' + esc(d.error || "Nothing new in Community right now.") + "</p>"; return foot("Your apps", "mine"); }
  const cats = [["all", "For you"], ...(d.categories || []).map((c) => [c, c])];
  const list = d.apps.filter((a) => st.cat === "all" || a.category === st.cat);
  const shown = st.more ? list : list.slice(0, 6);
  const rows = shown.map((a, i) => '<li class="ap-row"><span>' + tile(a) + '</span><span class="ap-t"><span class="ap-nm"><b>' + esc(a.title) + "</b>"
    + (a.category ? '<span class="ap-by">' + esc(a.category) + "</span>" : "") + "</span>"
    + '<span class="ap-line"><span class="ap-txt">' + esc(a.headline || "") + "</span><small>" + (a.installs ? num(a.installs) + " teams" : a.author ? "by " + esc(a.author) : "") + "</small></span></span>"
    + '<button class="ap-open" data-get="' + i + '" aria-label="Get ' + esc(a.title) + '">Get</button></li>').join("");
  $("pc-body").innerHTML = (cats.length > 1 ? seg("cat", st.cat, cats) : "") + '<ul class="ap-list">' + rows + "</ul>"
    + (list.length > 6 && !st.more ? '<button class="ap-more" data-more>' + (list.length - 6) + " more</button>" : "");
  document.querySelectorAll("[data-cat]").forEach((b) => b.onclick = () => { st.cat = b.dataset.cat; st.more = false; render(); });
  document.querySelectorAll("[data-get]").forEach((b) => b.onclick = () => link(shown[Number(b.dataset.get)].url));
  const m = document.querySelector("[data-more]"); if (m) m.onclick = () => { st.more = true; render(); };
  foot("Your apps", "mine");
}

function foot(label, to) {
  $("pc-note").textContent = to === "discover" ? "Ask for any app by name" : "Popular with teams on Papr";
  const b = $("pc-open");
  b.hidden = false; b.classList.remove("pc-solid");
  b.innerHTML = (to === "discover" ? GLOBE_INLINE : "") + esc(label);
  b.onclick = () => go(to);
  const build = $("pc-exp");
  build.hidden = false; build.textContent = "Build an app"; build.classList.add("pc-quiet");
  build.onclick = () => ask("I want to build a new Papr app.");
}

async function go(view) {
  st.view = view;
  if (view === "discover" && !st.discover) {
    st.loading = true; render();
    try { const r = await request("tools/call", { name: "papr_discover_apps", arguments: {} }); st.discover = r?.structuredContent || { error: "Couldn't load Community." }; }
    catch { st.discover = { error: "Couldn't load Community." }; }
    st.loading = false;
  }
  if (view === "mine" && !st.mine) {
    try { const r = await request("tools/call", { name: "papr_list_apps", arguments: {} }); st.mine = r?.structuredContent || { apps: [] }; } catch { st.mine = { apps: [] }; }
  }
  render();
}
function render() { (st.view === "discover" ? discover : mine)(); size(); }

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
    if (sc.view === "discover") { st.discover = sc; st.view = "discover"; }
    else { st.mine = { ...sc, note: params.content?.[0]?.text }; st.view = "mine"; }
    render();
  } else if (m.method === "ui/notifications/host-context-changed") theme(params);
  if (m.id !== undefined && m.method) send({ id: m.id, result: {} });
});

new ResizeObserver(size).observe(document.documentElement);
request("ui/initialize", { appInfo: { name: "papr-apps", version: "1.0.0" }, appCapabilities: { availableDisplayModes: ["inline"] }, protocolVersion: "${PROTOCOL}" })
  .then((r) => { theme(r.hostContext); send({ method: "ui/notifications/initialized", params: {} }); })
  .catch(() => {});
`;

export function renderAppsCardHtml(): string {
  const frame = frameHtml().replace('id="pc-tile">P<', `id="pc-tile"><img alt="" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(GRID_ICON)}"><`);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${CARD_CSS}${APPS_CSS}</style></head><body>
${frame}
<script type="module">${CARD_JS}</script></body></html>`;
}
