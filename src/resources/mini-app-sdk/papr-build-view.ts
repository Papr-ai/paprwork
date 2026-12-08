/**
 * The build view: what Pen is doing on a cloud build, drawn the same way everywhere it shows up —
 * the papr_build card in Claude / ChatGPT / any MCP host, and the /build/{runId} page that Pen SMS
 * links to. Input is memory's run record (GET /v1/cloud/agent-runs/{id}):
 *
 *   status   running | needs_input | done | failed
 *   progress say (Pen's latest sentence), items [{kind,label,detail}], looks {files,searches},
 *            helper (helper agent working now), plan [{text,status}], app {title,url,published}
 *
 * BUILD_VIEW_JS defines window-free functions only (renderBuild, buildTitle), so each surface owns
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
.bv{display:grid;gap:12px;min-width:0}
.bv-top{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--pc-mu)}
.bv-live{display:inline-flex;align-items:center;gap:6px;margin-left:auto}
.bv-live i{width:7px;height:7px;border-radius:50%;background:#12b76a;animation:bv-pulse 1.6s ease-in-out infinite}
@keyframes bv-pulse{50%{opacity:.35}}
.bv-say{margin:0;font-size:15px;font-weight:600;line-height:1.4;min-height:21px}
.bv-say.wait{color:var(--pc-mu);font-weight:500}
.bv-looks{font-size:12px;color:var(--pc-mu)}
.bv-helper{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:10px;background:var(--pc-soft);font-size:13px}
.bv-helper i{width:14px;height:14px;border-radius:50%;background:conic-gradient(from 0deg,#0161e0,#0bcdff,#0161e0);animation:bv-spin 1.4s linear infinite}
@keyframes bv-spin{to{transform:rotate(360deg)}}
.bv-h{margin:0;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--pc-mu)}
.bv-items{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.bv-items li{display:grid;grid-template-columns:22px minmax(0,1fr);gap:10px;align-items:start;animation:pc-in .3s ease both}
.bv-ic{width:22px;height:22px;border-radius:7px;display:grid;place-items:center;background:var(--pc-ac-bg);color:var(--pc-ac)}
.bv-ic svg{width:13px;height:13px}
.bv-items b{display:block;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bv-items small{display:block;font-size:12px;color:var(--pc-mu)}
.bv-k-backend .bv-ic{color:#d97706;background:rgba(217,119,6,.12)}
.bv-k-data .bv-ic,.bv-k-brief .bv-ic{color:#7c3aed;background:rgba(124,58,237,.12)}
.bv-k-check .bv-ic{color:#039855;background:rgba(3,152,85,.12)}
.bv-plan{list-style:none;margin:0;padding:0;display:grid;gap:4px;font-size:13px}
.bv-plan li{display:flex;gap:8px;color:var(--pc-mu)}.bv-plan li.on{color:var(--pc-fg);font-weight:600}.bv-plan li.ok{text-decoration:line-through}
.bv-q{padding:10px 12px;border-radius:10px;border:1px solid var(--pc-bd);background:var(--pc-soft);font-size:14px;white-space:pre-wrap}
.bv-q b{display:block;font-weight:600}.bv-opts{margin:8px 0 0;padding-left:20px;white-space:normal}.bv-opts li{margin:3px 0}.bv-q em{font-style:normal;font-size:11px;color:var(--pc-ac);white-space:nowrap}
.bv-choices{display:grid;gap:6px;margin-top:10px;white-space:normal}
.bv-opt{all:unset;box-sizing:border-box;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 12px;border-radius:10px;border:1px solid var(--pc-bd);background:var(--pc-bg,transparent);font-size:13px;color:var(--pc-fg)}
.bv-opt:hover{border-color:var(--pc-ac)}.bv-opt:focus-visible{outline:2px solid var(--pc-ac);outline-offset:2px}.bv-opt-else{color:var(--pc-mu)}
.bv-other{display:flex;gap:8px}.bv-other input{flex:1;min-width:0;font:inherit;font-size:13px;padding:8px 10px;border-radius:10px;border:1px solid var(--pc-ac);background:transparent;color:var(--pc-fg)}
.bv-sent{margin:6px 0 0;font-size:13px;color:var(--pc-mu)}
.bv-bad{color:var(--pc-err);font-size:14px;margin:0}
.bv-tally{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:12px;color:var(--pc-mu)}
.bv-more{font-size:12px;color:var(--pc-mu)}
@media (prefers-reduced-motion:reduce){.bv-live i,.bv-helper i,.bv-items li{animation:none}}
`;

export const BUILD_VIEW_JS = String.raw`
const BV_ICON = ${JSON.stringify(ICON)};
const bvEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const bvIcon = (k) => '<span class="bv-ic"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="' + (BV_ICON[k] || BV_ICON.screen) + '"/></svg></span>';
const BV_WORD = { brief: ["brief", "briefs"], data: ["data change", "data changes"], screen: ["screen", "screens"], backend: ["server action", "server actions"], job: ["job", "jobs"], check: ["check", "checks"] };
function bvElapsed(run) {
  // Memory sends naive UTC ("2026-12-08T08:43:00.151"); without a zone the browser reads it as local time.
  const raw = String(run.startedAt || "");
  const t = Date.parse(raw && !/(Z|[+-]\d\d:?\d\d)$/.test(raw) ? raw + "Z" : raw); if (!t) return "";
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function buildTitle(run) {
  const app = run.progress?.app?.title;
  if (run.status === "done") return app || "Pen finished";
  if (run.status === "failed") return app ? "Couldn't finish " + app : "The build didn't finish";
  if (run.status === "needs_input") return "Pen has a question";
  return app ? "Building " + app : "Pen is working";
}
function bvItems(items, limit) {
  const list = limit ? items.slice(-limit) : items;
  const more = items.length - list.length;
  return (more > 0 ? '<span class="bv-more">+' + more + ' earlier</span>' : "") + '<ul class="bv-items">' + list.map((i) =>
    '<li class="bv-k-' + bvEsc(i.kind) + '">' + bvIcon(i.kind) + "<span><b>" + bvEsc(i.label) + "</b>" + (i.detail ? "<small>" + bvEsc(i.detail) + "</small>" : "") + "</span></li>").join("") + "</ul>";
}
function bvTally(items) {
  const n = {}; items.forEach((i) => { n[i.kind] = (n[i.kind] || 0) + 1; });
  return '<div class="bv-tally">' + Object.keys(n).map((k) => "<span>" + n[k] + " " + (BV_WORD[k] || [k, k])[n[k] === 1 ? 0 : 1] + "</span>").join("") + "</div>";
}
/** Pen's ask_user: the question and its options only. choose = tappable options (the chat card),
 *  always ending with "Something else" so the person can type their own answer. */
function bvAsk(ask, fallback, choose) {
  if (!ask || !ask.question || !(ask.options || []).length) return '<div class="bv-q">' + bvEsc(fallback || "Pen needs more information.") + "</div>";
  const pick = (i) => (i === ask.recommended ? "<em>Pen's pick</em>" : "");
  const head = '<div class="bv-q"><b>' + bvEsc(ask.question) + "</b>";
  if (!choose) return head + '<ul class="bv-opts">' + ask.options.map((o, i) => "<li>" + bvEsc(o) + " " + pick(i) + "</li>").join("") + "</ul></div>";
  if (choose.answered) return head + '<p class="bv-sent">You answered: ' + bvEsc(choose.answered) + "</p></div>";
  const opts = ask.options.map((o, i) => '<button class="bv-opt" data-act="pick" data-i="' + i + '"><span>' + bvEsc(o) + "</span>" + pick(i) + "</button>");
  opts.push(choose.other
    ? '<form class="bv-other"><input id="bv-other-in" maxlength="500" placeholder="Type your answer" autocomplete="off"><button class="pc-open pc-solid" type="submit">Send</button></form>'
    : '<button class="bv-opt bv-opt-else" data-act="other"><span>Something else…</span></button>');
  return head + '<div class="bv-choices">' + opts.join("") + "</div></div>";
}
/** opts.receipt: the done view's "How Pen built it" side. opts.limit: rows shown while live. */
function renderBuild(run, opts) {
  opts = opts || {};
  const p = run.progress || {}, items = p.items || [], looks = p.looks || {};
  const live = run.status === "running";
  const out = ['<div class="bv">'];
  if (opts.receipt) {
    out.push(bvTally(items), '<p class="bv-h">What Pen made and checked</p>', bvItems(items, 0));
    return out.join("") + "</div>";
  }
  out.push('<div class="bv-top"><span class="tab">' + bvElapsed(run) + "</span>" + (live ? '<span class="bv-live"><i></i>Live</span>' : "") + "</div>");
  if (run.status === "failed") out.push('<p class="bv-bad">' + bvEsc(run.error || "Pen stopped before finishing.") + "</p>");
  else if (run.status === "needs_input") out.push(bvAsk(p.ask, run.message || p.say, opts.choose));
  else if (live) out.push('<p class="bv-say' + (p.say ? "" : " wait") + '">' + bvEsc(p.say || "Thinking…") + "</p>");
  const l = [looks.files ? "read " + looks.files + (looks.files === 1 ? " file" : " files") : "", looks.searches ? looks.searches + (looks.searches === 1 ? " search" : " searches") : ""].filter(Boolean);
  if (l.length && live) out.push('<div class="bv-looks">' + l.join(" · ") + "</div>");
  if (p.helper && live) out.push('<div class="bv-helper"><i></i><span><b>' + bvEsc(p.helper) + "</b> is working on part of this</span></div>");
  if (p.plan && p.plan.length) out.push('<ul class="bv-plan">' + p.plan.map((s) => '<li class="' + (s.status === "completed" ? "ok" : s.status === "in_progress" ? "on" : "") + '">' + bvEsc(s.text) + "</li>").join("") + "</ul>");
  if (items.length) out.push('<p class="bv-h">Made so far</p>', bvItems(items, opts.limit ?? 5));
  return out.join("") + "</div>";
}
`;
