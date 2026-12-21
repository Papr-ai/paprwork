/**
 * The build view: what Pen is doing on a cloud build, drawn the same way everywhere it shows up —
 * the papr_build_app card in Claude / ChatGPT / any MCP host, and the /build/{runId} page that Pen SMS
 * links to. Input is memory's run record (GET /v1/cloud/agent-runs/{id}):
 *
 *   status   running | needs_input | done | failed
 *   progress say (Pen's latest sentence or thinking), doing (what it's doing now), ask (ask_user), items [{kind,label,detail}], looks {files,searches},
 *            helper (helper agent working now), plan [{text,status}], app {title,url,published}
 *
 * BUILD_VIEW_JS defines window-free functions only (renderBuild, buildTitle, bvAnswer/bvMd), so each surface owns
 * its own transport: the card asks the host (tools/call), the page fetches its own API.
 */

const ICON: Record<string, string> = {
  brief: "M4 2.5h6l2.5 2.5v8.5h-8.5zM6 7h4M6 9.5h4",
  data: "M3 4.5c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2zM3 4.5v7c0 1.1 2.2 2 5 2s5-.9 5-2v-7M3 8c0 1.1 2.2 2 5 2s5-.9 5-2",
  screen: "M2.5 3.5h11v8h-11zM6 13.5h4",
  backend: "M9 2 4 9h4l-1 5 5-7H8z",
  job: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3l2 1.5",
  check: "M3.5 8.5 6.5 11.5 12.5 4.5",
};

export const BUILD_CSS = `
.bv{display:grid;gap:12px;min-width:0;font-size:13px;line-height:1.45}
.bv-now{display:flex;align-items:flex-start;gap:9px;min-width:0}
.bv-now .bv-say{flex:1;min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;overflow:hidden;overflow-wrap:anywhere;white-space:normal;text-overflow:ellipsis}
.bv-now .bv-say .bv-flip{display:inline}
.bv-now .bv-pen{margin-top:1px}.bv-now .bv-time{margin-top:2px}
.bv-time{flex:none;font-size:12px;color:var(--pc-mu);font-variant-numeric:tabular-nums}
.bv-pen{flex:none;width:18px;height:20px;display:inline-grid;place-items:center}.bv-pen svg{width:100%;height:100%;overflow:visible}
.bv-pen .b{opacity:.26}.bv-pen .tr{filter:drop-shadow(0 0 1.6px #00ACFA)}
.bv-pen .tr path{stroke-dasharray:calc(var(--L) * 1px) 3px;stroke-dashoffset:calc(var(--L) * 1px);animation:bv-replay 2.8s cubic-bezier(.5,.05,.25,1) infinite}
.bv-pen .t1{--L:.32;opacity:.2}.bv-pen .t2{--L:.17;opacity:.5}.bv-pen .t3{--L:.06}
@keyframes bv-replay{0%{stroke-dashoffset:calc(var(--L) * 1px)}76%,100%{stroke-dashoffset:calc((var(--L) - 1.34) * 1px)}}
.bv-say{margin:0;font-size:13px;font-weight:400;line-height:1.4;min-height:18px;color:var(--pc-mu)}
.bv-shim{background:linear-gradient(90deg,var(--pc-mu) 0%,var(--pc-mu) 35%,var(--pc-fg) 50%,var(--pc-mu) 65%,var(--pc-mu) 100%);background-size:300% 100%;
-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;animation:bv-shimmer 2s ease-in-out infinite}
@keyframes bv-shimmer{0%{background-position:100% 0}100%{background-position:-100% 0}}
.bv-flip{display:inline-block;animation:pc-in .25s ease-out}.bv-flip.bv-shim{animation:pc-in .25s ease-out,bv-shimmer 2s ease-in-out infinite}
.bv-looks{font-size:12px;color:var(--pc-mu);opacity:.85;margin-top:-6px;font-variant-numeric:tabular-nums}
.bv-helper{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--pc-mu)}.bv-helper b{color:var(--pc-fg);font-weight:600}
.bv-helper i{width:14px;height:14px;border-radius:50%;background:conic-gradient(from 0deg,#0161e0,#0bcdff,#0161e0);animation:bv-spin 1.4s linear infinite}
@keyframes bv-spin{to{transform:rotate(360deg)}}
.bv-h{margin:0 0 -6px;font-size:11px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--pc-mu);opacity:.85}
.bv-items{list-style:none;margin:0;padding:0;display:grid;gap:7px}
.bv-items li{display:grid;grid-template-columns:22px minmax(0,1fr);gap:8px;align-items:start;animation:pc-in .25s ease both}
.bv-ic{width:22px;height:22px;border-radius:7px;display:grid;place-items:center;background:var(--pc-ac-bg);color:var(--pc-ac)}
.bv-ic svg{width:14px;height:14px}
.bv-items b{display:block;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bv-items small{display:block;font-size:12px;color:var(--pc-mu)}
.bv-k-backend .bv-ic{color:#d97706;background:rgba(217,119,6,.1)}.bv-k-data .bv-ic{color:#7c3aed;background:rgba(124,58,237,.1)}
.bv-k-brief .bv-ic{color:#db2777;background:rgba(219,39,119,.1)}.bv-k-job .bv-ic{color:#0891b2;background:rgba(8,145,178,.1)}.bv-k-check .bv-ic{color:#0f9d58;background:rgba(15,157,88,.1)}
.bv-plan{list-style:none;margin:0;padding:0;display:grid;gap:5px;font-size:13px}
.bv-plan li{display:flex;gap:8px;color:var(--pc-mu)}.bv-plan li.on{color:var(--pc-fg);font-weight:600}.bv-plan li.ok{text-decoration:line-through;opacity:.7}.bv-plan li.bv-more{text-decoration:none;opacity:1;font-size:12px}
.bv-ask{display:grid;gap:8px;padding:16px 18px;border-radius:20px;border:1px solid var(--pc-bd);color:var(--pc-fg);
background:linear-gradient(160deg,rgba(0,96,224,.075),rgba(0,172,250,.035) 60%,rgba(255,255,255,.7));box-shadow:inset 0 1px 0 rgba(255,255,255,.85),0 12px 32px rgba(0,96,224,.08)}
[data-theme=dark] .bv-ask{background:linear-gradient(160deg,rgba(76,157,255,.13),rgba(0,172,250,.05) 60%,rgba(255,255,255,.02));box-shadow:inset 0 1px 0 rgba(255,255,255,.05),0 12px 32px rgba(0,0,0,.3)}
.bv-ask header{display:flex;align-items:center;gap:8px}
.bv-ask small{font-size:11.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--pc-ac)}
.bv-chip{margin-left:auto;padding:2px 9px;border-radius:999px;font-size:11.5px;font-weight:600;font-style:normal;color:var(--pc-ac);background:var(--pc-ac-bg);white-space:nowrap}
.bv-ask h3{margin:0;font-size:16px;line-height:1.3;letter-spacing:-.015em;font-weight:600}
.bv-acts{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}
.bv-opt{all:unset;box-sizing:border-box;cursor:pointer;display:inline-flex;align-items:center;gap:6px;padding:9px 14px;border-radius:11px;
border:1px solid var(--pc-bd);background:var(--pc-ac-bg);color:var(--pc-ac);font-size:13.5px;font-weight:600;line-height:1.3}
.bv-opt:hover{filter:brightness(1.05)}.bv-opt:focus-visible{outline:2px solid var(--pc-ac);outline-offset:2px}
.bv-opt[disabled]{opacity:.5;cursor:default}
.bv-opt em{font-style:normal;font-size:11px;font-weight:500;opacity:.75}
.bv-opt-else{background:transparent;border-color:transparent;color:var(--pc-mu);font-weight:500}.bv-opt-else:hover{background:var(--pc-soft);color:var(--pc-fg)}
.bv-other{display:flex;gap:8px;margin-top:4px}
.bv-other input{flex:1;min-width:0;font:inherit;font-size:13.5px;padding:9px 12px;border-radius:11px;border:1px solid var(--pc-ac);background:var(--pc-glass);color:var(--pc-fg);outline:none}
.bv-ask-next{margin:0;font-size:12.5px;color:var(--pc-mu)}
.bv-said{margin:0;padding:10px 12px;border-radius:12px;background:var(--pc-ac-bg);color:var(--pc-mu)}.bv-said b{color:var(--pc-fg);font-weight:600}
.bv-bad{color:var(--pc-err);font-size:14px;margin:0}
.bv-ans{position:relative;max-height:360px;overflow:hidden}.bv-ans.open{max-height:none}
.bv-ans.clip{-webkit-mask-image:linear-gradient(#000 75%,transparent);mask-image:linear-gradient(#000 75%,transparent)}
.bv-ans-more{border:0;background:none;color:var(--pc-ac);font:inherit;font-size:12px;font-weight:600;cursor:pointer;padding:0;justify-self:start}
.bv-md{font-size:13.5px;line-height:1.55;color:var(--pc-fg);overflow-wrap:anywhere;min-width:0}
.bv-md>:first-child{margin-top:0}.bv-md>:last-child{margin-bottom:0}
.bv-md p,.bv-md ul,.bv-md ol,.bv-md pre,.bv-md table,.bv-md blockquote{margin:0 0 9px}
.bv-md h4{margin:14px 0 6px;font-size:15px;font-weight:650;letter-spacing:-.01em}.bv-md h5{margin:12px 0 4px;font-size:13.5px;font-weight:650}
.bv-md ul,.bv-md ol{padding-left:20px}.bv-md li{margin:2px 0}
.bv-md a{color:var(--pc-ac);text-decoration:none}.bv-md a:hover{text-decoration:underline}
.bv-md code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;padding:1px 5px;border-radius:5px;background:var(--pc-soft)}
.bv-md pre{padding:10px 12px;border-radius:10px;background:var(--pc-soft);overflow:auto}.bv-md pre code{padding:0;background:none}
.bv-md blockquote{padding-left:10px;border-left:3px solid var(--pc-bd);color:var(--pc-mu)}
.bv-md hr{border:0;border-top:1px solid var(--pc-bd);margin:12px 0}
.bv-md table{border-collapse:collapse;font-size:12.5px;display:block;overflow:auto}.bv-md th,.bv-md td{border:1px solid var(--pc-bd);padding:5px 8px;text-align:left;vertical-align:top}.bv-md th{background:var(--pc-soft);font-weight:600}
.bv-ask .bv-md{font-size:14px}
.bv-tally{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:12px;color:var(--pc-mu)}
.bv-more{font-size:11px;font-style:normal;font-weight:500;letter-spacing:0;text-transform:none;color:var(--pc-mu)}
@media (prefers-reduced-motion:reduce){.bv-pen .tr path{animation:none;stroke-dashoffset:0}.bv-pen :is(.t2,.t3){opacity:0}.bv-pen .b{opacity:1}.bv-helper i,.bv-items li,.bv-shim,.bv-flip{animation:none}.bv-shim{-webkit-text-fill-color:currentColor}}
`;

export const BUILD_VIEW_JS = String.raw`
const BV_ICON = ${JSON.stringify(ICON)};
const bvEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const bvIcon = (k) => '<span class="bv-ic"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="' + (BV_ICON[k] || BV_ICON.screen) + '"/></svg></span>';
const BV_PEN_D = "M27.9998 101.5C-11.5 158 6.99988 51 43.4008 60.5002C99.2884 75.0861 115.18 20.7781 83.6804 8.27816C40.2693 -8.94844 51.9998 65 27.9998 101.5Z";
const BV_PEN = '<span class="bv-pen" aria-hidden="true"><svg viewBox="-6 -6 117 136" fill="none"><defs><linearGradient id="bvPenG" x1="17" y1="89" x2="69" y2="36" gradientUnits="userSpaceOnUse"><stop stop-color="#0060E0"/><stop offset=".6" stop-color="#00ACFA"/><stop offset="1" stop-color="#0BCDFF"/></linearGradient></defs>' +
  '<path class="b" d="' + BV_PEN_D + '" stroke="url(#bvPenG)" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<g class="tr" stroke="url(#bvPenG)" stroke-width="11" stroke-linecap="round" stroke-linejoin="round">' +
  ['t1', 't2', 't3'].map((c) => '<path class="' + c + '" pathLength="1" d="' + BV_PEN_D + '"/>').join('') + '</g></svg></span>';
const BV_WORD = { brief: ["brief", "briefs"], data: ["data change", "data changes"], screen: ["screen", "screens"], backend: ["server action", "server actions"], job: ["job", "jobs"], check: ["check", "checks"] };
function bvElapsed(run) {
  // Memory sends naive UTC ("2026-12-08T08:43:00.151"); without a zone the browser reads it as local time.
  const raw = String(run.startedAt || "");
  const t = Date.parse(raw && !/(Z|[+-]\d\d:?\d\d)$/.test(raw) ? raw + "Z" : raw); if (!t) return "";
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
/** Pen's markdown as safe HTML: everything is escaped first; links only ever go to http(s). */
function bvInline(s) {
  const parts = String(s ?? "").split("\u0060");
  if (parts.length % 2 === 0) parts[parts.length - 2] += "\u0060" + parts.pop(); // an unpaired backtick stays text
  return parts.map((t, i) => i % 2 ? "<code>" + bvEsc(t) + "</code>" : bvEsc(t)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, x, u) => '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + x + "</a>")
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g, (m, pre, u) => pre + '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + u + "</a>")
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (m, a, b) => "<b>" + (a || b) + "</b>")
    .replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, "$1<i>$2</i>")).join("");
}
function bvMd(md) {
  const out = [];
  let para = [], list = "", rows = null, code = null;
  const end = () => {
    if (para.length) out.push("<p>" + para.map(bvInline).join("<br>") + "</p>"); para = [];
    if (list) out.push("</" + list + ">"); list = "";
    if (rows) out.push("<table>" + rows.map((r, i) => "<tr>" + r.map((c) => (i ? "<td>" : "<th>") + bvInline(c) + (i ? "</td>" : "</th>")).join("") + "</tr>").join("") + "</table>"); rows = null;
  };
  for (const ln of String(md ?? "").replace(/\r/g, "").split("\n")) {
    const fence = /^\s*\u0060\u0060\u0060/.test(ln);
    if (code) { if (fence) { out.push("<pre><code>" + bvEsc(code.join("\n")) + "</code></pre>"); code = null; } else code.push(ln); continue; }
    if (fence) { end(); code = []; continue; }
    let m;
    if (!ln.trim()) { end(); continue; }
    if ((m = /^\s*\|(.*)\|\s*$/.exec(ln))) {
      if (!rows) { end(); rows = []; }
      const cells = m[1].split("|").map((c) => c.trim());
      if (!cells.every((c) => /^:?-+:?$/.test(c))) rows.push(cells);
      continue;
    }
    if (rows) end();
    if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(ln))) { end(); const h = m[1].length <= 2 ? "h4" : "h5"; out.push("<" + h + ">" + bvInline(m[2]) + "</" + h + ">"); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(ln)) { end(); out.push("<hr>"); continue; }
    if ((m = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(ln))) {
      const t = /\d/.test(m[1]) ? "ol" : "ul";
      if (para.length || list !== t) { end(); out.push("<" + t + ">"); list = t; }
      out.push("<li>" + bvInline(m[2]) + "</li>"); continue;
    }
    if ((m = /^>\s?(.*)$/.exec(ln))) { end(); out.push("<blockquote>" + bvInline(m[1]) + "</blockquote>"); continue; }
    if (list) end();
    para.push(ln.trim());
  }
  if (code) out.push("<pre><code>" + bvEsc(code.join("\n")) + "</code></pre>");
  end();
  return out.join("");
}
/** Pen's full answer (research runs, or a run that made no app). open: no height limit. */
function bvAnswer(text, open) {
  const html = bvMd(text);
  if (!html) return "";
  return '<div class="bv-ans' + (open ? " open" : "") + '"><div class="bv-md">' + html + '</div></div>' +
    (open === undefined ? "" : '<button class="bv-ans-more" data-act="more" hidden>' + (open ? "Show less" : "Show more") + "</button>");
}
/** After drawing: fade and offer Show more only when the answer is actually cut off. */
function bvFit(root) {
  const a = root && root.querySelector(".bv-ans"), b = root && root.querySelector(".bv-ans-more");
  if (!a) return;
  const cut = !a.classList.contains("open") && a.scrollHeight > a.clientHeight + 4;
  a.classList.toggle("clip", cut);
  if (b) b.hidden = !cut && !a.classList.contains("open");
}
/** The app's own icon for the header tile, once Pen made one; else its first letter. */
function bvTile(el, app) {
  if (!el || !app) return;
  const ic = String(app.icon || "");
  const src = /^data:image\/(png|jpeg|webp);base64,/.test(ic) ? ic : /^\s*<svg[\s>]/i.test(ic)
    ? "data:image/svg+xml;charset=utf-8," + encodeURIComponent(/\bxmlns=/.test(ic) ? ic : ic.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')) : "";
  // A raster icon (the brand droplet) fills the tile as-is; a line SVG sits inside it and follows the theme.
  el.classList.toggle("pt-photo", /^data:image\/(png|jpeg|webp)/.test(src));
  if (src) { if (el.dataset.src !== src) { el.dataset.src = src; el.innerHTML = '<img alt="" src="' + bvEsc(src) + '">'; } }
  else if (app.title) el.textContent = app.title.trim().charAt(0).toUpperCase();
}
function buildTitle(run) {
  const app = run.progress?.app?.title;
  if (run.status === "done") return app || (run.kind === "ask" ? "Pen's answer" : "Pen finished");
  if (run.status === "failed") return app ? "Couldn't finish " + app : "The build didn't finish";
  if (run.status === "needs_input") return "Pen has a question";
  if (run.status === "answered") return "Pen is carrying on";
  return app || "Pen is working";
}
function bvItems(items, limit) {
  const list = limit ? items.slice(-limit) : items;
  return '<ul class="bv-items">' + list.map((i) =>
    '<li class="bv-k-' + bvEsc(i.kind) + '">' + bvIcon(i.kind) + "<span><b>" + bvEsc(i.label) + "</b>" + (i.detail ? "<small>" + bvEsc(i.detail) + "</small>" : "") + "</span></li>").join("") + "</ul>";
}
function bvTally(items) {
  const n = {}; items.forEach((i) => { n[i.kind] = (n[i.kind] || 0) + 1; });
  return '<div class="bv-tally">' + Object.keys(n).map((k) => "<span>" + n[k] + " " + (BV_WORD[k] || [k, k])[n[k] === 1 ? 0 : 1] + "</span>").join("") + "</div>";
}
/** Pen's ask_user, in the same family as Pen's mention cards: small "Pen asks", the question as the
 *  title, its options as buttons and always a last "Something else…" that opens a text box.
 *  choose = { other, answered, busy, error, next }: the surface's answer state. */
function bvAsk(ask, fallback, choose) {
  choose = choose || {};
  if (!ask || !ask.question || !(ask.options || []).length) {
    // A short plain question stays a heading; anything longer or formatted reads as Pen wrote it.
    const f = String(fallback || "Pen needs more information.").trim();
    return '<div class="bv-ask">' + (f.length > 160 || /\n|^#|\*\*|\u0060|^\s*[-*\d]/m.test(f) ? '<div class="bv-md">' + bvMd(f) + "</div>" : "<h3>" + bvEsc(f) + "</h3>") + "</div>";
  }
  const head = '<section class="bv-ask" aria-label="Question from Pen"><header><small>Pen asks</small><em class="bv-chip">' +
    (choose.answered ? "Sent" : "Build paused") + "</em></header><h3>" + bvEsc(ask.question) + "</h3>";
  if (choose.answered) return head + '<p class="bv-said">You answered: <b>' + bvEsc(choose.answered) + "</b></p></section>";
  const dis = choose.busy ? " disabled" : "";
  const opts = ask.options.map((o, i) => '<button class="bv-opt" data-act="pick" data-i="' + i + '"' + dis + ">" + bvEsc(o) +
    (i === ask.recommended ? "<em>Pen's pick</em>" : "") + "</button>");
  const other = choose.other
    ? '<form class="bv-other"><input id="bv-other-in" maxlength="500" placeholder="Tell Pen in your own words" autocomplete="off"' + dis + '><button class="pc-open pc-solid" type="submit"' + dis + ">Send</button></form>"
    : "";
  if (!choose.other) opts.push('<button class="bv-opt bv-opt-else" data-act="other"' + dis + ">Something else…</button>");
  return head + '<div class="bv-acts">' + opts.join("") + "</div>" + other +
    (choose.error ? '<p class="bv-bad">' + bvEsc(choose.error) + "</p>" : choose.next ? '<p class="bv-ask-next">' + bvEsc(choose.next) + "</p>" : "") + "</section>";
}
function bvPlan(plan) {
  const li = (s) => '<li class="' + (s.status === "completed" ? "ok" : s.status === "in_progress" ? "on" : "") + '">' + bvEsc(s.text) + "</li>";
  const done = plan.filter((s) => s.status === "completed").length;
  // Up to 5 steps show in full. Past that, finished steps fold into one line so what's happening now stays in view.
  const fold = plan.length > 5 ? Math.min(done, plan.length - 4) : 0;
  return '<ul class="bv-plan">' + (fold > 0 ? '<li class="bv-more">+' + fold + " done</li>" : "") + plan.filter((s, i) => !(fold > 0 && s.status === "completed" && plan.slice(0, i + 1).filter((x) => x.status === "completed").length <= fold)).map(li).join("") + "</ul>";
}
/** opts.receipt: the done view's "How Pen built it" side. opts.limit: rows shown while live. */
function renderBuild(run, opts) {
  opts = opts || {};
  const p = run.progress || {}, items = p.items || [], looks = p.looks || {};
  const live = run.status === "running";
  const out = ['<div class="bv">'];
  if (opts.receipt) {
    out.push(bvTally(items));
    if (p.plan && p.plan.length) out.push('<p class="bv-h">Pen\'s plan</p>', bvPlan(p.plan));
    out.push('<p class="bv-h">What Pen made and checked</p>', bvItems(items, 0));
    return out.join("") + "</div>";
  }
  if (run.status === "failed") out.push('<p class="bv-bad">' + bvEsc(run.error || "Pen stopped before finishing.") + "</p>");
  else if (run.status === "needs_input") out.push(bvAsk(p.ask, run.message || p.say, opts.choose));
  else if (run.status === "answered") out.push('<p class="bv-say">You answered Pen. It\'s carrying on.</p>');
  else if (live) {
    // Pen's latest words (its reply text or its thinking), else what it's doing, like Working in Papr Work.
    const line = p.say || p.doing || "Getting started…";
    out.push('<div class="bv-now">' + BV_PEN + '<p class="bv-say"><span class="bv-flip bv-shim" data-k="' + bvEsc(line.length + ":" + line.slice(0, 12)) + '">' + bvEsc(line) + '</span></p><span class="bv-time tab">' + bvElapsed(run) + "</span></div>");
  }
  const l = [p.say && p.doing ? p.doing : "", looks.files ? "read " + looks.files + (looks.files === 1 ? " file" : " files") : "", looks.searches ? looks.searches + (looks.searches === 1 ? " search" : " searches") : ""].filter(Boolean);
  if (l.length && live) out.push('<div class="bv-looks">' + l.join(" · ") + "</div>");
  if (p.helper && live) out.push('<div class="bv-helper"><i></i><span><b>' + bvEsc(p.helper) + "</b> is working on part of this</span></div>");
  if (p.plan && p.plan.length) out.push(bvPlan(p.plan));
  const lim = opts.limit ?? 5, more = lim ? Math.max(0, items.length - lim) : 0;
  if (items.length) out.push('<p class="bv-h">Made so far' + (more ? ' <em class="bv-more">+' + more + " earlier</em>" : "") + "</p>", bvItems(items, lim));
  return out.join("") + "</div>";
}
`;
