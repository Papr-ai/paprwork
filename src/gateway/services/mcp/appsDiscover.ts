/**
 * Discover view of the "Your apps" card (papr_discover_apps). Same design as the Prototyper's
 * Claude × Papr Discover and Papr Work's Community grid:
 *
 *   Browse   one hero app (its cover picture, name, headline, how many teams use it) and a
 *            two-column grid of the same card Papr Work uses: picture, icon, name, who made it,
 *            Preview + Get. Two cards, then "Show N more": no sideways carousel, nothing clipped.
 *   App      Preview (or tapping a picture) opens the app's page in the same card: picture,
 *            description, how it works (gallery), what it runs and needs, then Get.
 *
 * Pictures are the listing's own catalogMedia (cover + gallery, light/dark sets). Cover videos
 * only play while hovered, so a chat full of cards stays still. Get opens the app's Community
 * page, where Papr installs it.
 *
 * Plain strings spliced into appsCard.ts: they use its helpers (esc, num, tile, seg, link, head, st).
 */

export const DISCOVER_CSS = String.raw`
.dc-hit{all:unset;box-sizing:border-box;cursor:pointer;display:block;position:relative;border-radius:16px}
.dc-hit:focus-visible,.dc-pill:focus-visible,.dc-back:focus-visible,.dc-more:focus-visible{outline:2px solid var(--pc-ac);outline-offset:3px}
.dc-pic{position:relative;display:block;overflow:hidden;border-radius:16px;background:var(--pc-soft);box-shadow:inset 0 0 0 1px var(--pc-bd);transition:box-shadow .25s}
.dc-pic.lg{aspect-ratio:2.4/1}.dc-pic.sm{aspect-ratio:2/1;border-radius:14px}.dc-pic.st{aspect-ratio:16/10;border-radius:10px}
.dc-pic>img,.dc-pic>video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.dc-hit:hover .dc-pic{box-shadow:inset 0 0 0 1px var(--pc-bd),0 10px 26px -14px rgba(1,60,140,.45)}
.dc-hit{transition:transform .35s cubic-bezier(.2,.8,.2,1)}.dc-hit:hover{transform:translateY(-2px)}
.dc-pic>img,.dc-pic>video{transition:transform .6s cubic-bezier(.2,.8,.2,1)}.dc-hit:hover .dc-pic>img,.dc-hit:hover .dc-pic>video{transform:scale(1.045)}
@media (prefers-reduced-motion:reduce){.dc-hit,.dc-hit:hover,.dc-pic>img,.dc-pic>video{transition:none;transform:none!important}}
.dc-ph{position:absolute;inset:0;display:grid;place-items:center;background:radial-gradient(120% 90% at 50% 0%,var(--pc-ac-bg),transparent 70%)}
.dc-ph .ap-tile{width:56px;height:56px}
.dc-eye{position:absolute;left:12px;top:12px;font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;padding:4px 9px;border-radius:999px;
color:#fff;background:rgba(10,14,24,.55);backdrop-filter:blur(10px)}
.dc-hero{display:grid;gap:10px;min-width:0}
.dc-id{display:flex;align-items:center;gap:12px;min-width:0}
.dc-id .ap-tile{width:44px;height:44px}
.dc-name{display:block;font-size:16px;font-weight:650;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dc-out{display:block;font-size:13.5px;color:var(--pc-mu);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dc-acts{display:flex;gap:6px;flex:none}
.dc-pill{all:unset;cursor:pointer;white-space:nowrap;padding:5px 12px;border-radius:999px;font-size:13px;font-weight:600;color:var(--pc-ac);background:var(--pc-ac-bg)}
.dc-pill:hover{background:var(--pc-soft);box-shadow:inset 0 0 0 1px var(--pc-bd)}.dc-pill:active{transform:scale(.96)}
.dc-pill.dc-solid{color:#fff;background:var(--pc-cta);box-shadow:0 4px 14px rgba(1,97,224,.28);padding:7px 16px;font-size:14px;font-weight:700}
.dc-proof{margin:0;font-size:13px;color:var(--pc-mu)}.dc-proof b{color:var(--pc-fg);font-weight:600}
.dc-label{font-size:11px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--pc-mu)}
.dc-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 14px}
.dc-mc{display:grid;gap:8px;min-width:0}
.dc-mid{display:flex;align-items:center;gap:8px;min-width:0}
.dc-mid .ap-tile{width:30px;height:30px}
.dc-mid .ap-t{flex:1;gap:0}
.dc-mid b{display:block;font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dc-mid small{display:block;font-size:12px;color:var(--pc-mu);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dc-mid .dc-pill{padding:4px 10px;font-size:12.5px}
.dc-more{all:unset;cursor:pointer;justify-self:center;font-size:13px;font-weight:600;color:var(--pc-ac);padding:4px 10px}
.dc-back{all:unset;cursor:pointer;justify-self:start;display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:600;color:var(--pc-ac)}
.dc-desc{margin:0;font-size:14px;line-height:1.55;color:var(--pc-fg)}
.dc-steps{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.dc-steps li{display:grid;gap:6px;font-size:12.5px;line-height:1.4;color:var(--pc-mu)}
.dc-facts{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.dc-facts span{display:grid;gap:2px;padding:8px 11px;border-radius:12px;background:var(--pc-soft);font-size:12.5px;color:var(--pc-fg)}
.dc-facts em{font-style:normal;font-size:10.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--pc-mu)}
#pc-open.dc-solid{color:#fff;border-color:transparent;background:var(--pc-cta);box-shadow:0 4px 14px rgba(1,97,224,.28)}
@media (max-width:560px){.dc-grid,.dc-steps{grid-template-columns:minmax(0,1fr)}.dc-pic.lg{aspect-ratio:16/10}.dc-hero .dc-acts .dc-pill:first-child{display:none}}
`;

export const DISCOVER_JS = String.raw`
const scheme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
/** Items made for this appearance win, else the unscoped ones (same rule as Papr Work). */
function media(a, role) {
  const all = (a.media || []).filter((m) => m.role === role);
  const own = all.filter((m) => m.scheme === scheme());
  return own.length ? own : all.filter((m) => !m.scheme);
}
function picture(m, a, cls) {
  const still = m ? (m.kind === "video" ? m.poster : m.url) : "";
  const vid = m && m.kind === "video" && m.url
    ? '<video muted loop playsinline preload="none" src="' + esc(m.url) + '"' + (still ? ' poster="' + esc(still) + '"' : "") + "></video>" : "";
  const img = !vid && still ? '<img alt="' + esc(m.alt || "") + '" loading="lazy" src="' + esc(still) + '">' : "";
  return '<span class="dc-pic ' + cls + '"><span class="dc-ph">' + tile(a) + "</span>" + (vid || img) + "</span>";
}
const cover = (a, cls) => picture(media(a, "cover")[0], a, cls);
const proof = (a) => (a.installs ? "<b>" + num(a.installs) + "</b> teams use it" : a.author ? "By " + esc(a.author) : "Papr Community");
/** Have it: Open it in the chat. Don't: Get opens its Community page in Papr. */
const getLabel = (a) => (a.have ? "Open" : "Get");
const getIt = (a) => (a.have ? ask("Open " + a.title + " from Papr.") : link(a.url));
const acts = (i, a) => '<span class="dc-acts"><button class="dc-pill" data-see="' + i + '">Preview</button><button class="dc-pill" data-get="' + i + '">' + getLabel(a) + "</button></span>";

function discover() {
  const d = st.discover;
  head("Discover", "Papr Community");
  if (st.loading || !d) { $("pc-body").innerHTML = '<p class="ap-empty">Finding apps for you…</p>'; return foot("Your apps", "mine"); }
  if (d.error || !d.apps?.length) { $("pc-body").innerHTML = '<p class="ap-empty">' + esc(d.error || "Nothing in Community right now.") + "</p>"; return foot("Your apps", "mine"); }
  if (st.detail) return appPage(st.detail);
  const cats = [["all", "For you"], ...(d.categories || []).map((c) => [c, c])];
  const list = d.apps.filter((a) => st.cat === "all" || a.category === st.cat);
  const top = list[0], rest = list.slice(1);
  const shown = st.more ? rest : rest.slice(0, 2);
  const hero = '<article class="dc-hero"><button class="dc-hit" data-see="0" aria-label="Preview ' + esc(top.title) + '">' + cover(top, "lg")
    + '<span class="dc-eye">' + esc(st.cat === "all" ? "Picked for you" : st.cat) + "</span></button>"
    + '<div class="dc-id">' + tile(top) + '<span class="ap-t"><b class="dc-name">' + esc(top.title) + '</b><span class="dc-out">' + esc(top.headline || "") + "</span></span>" + acts(0, top) + "</div>"
    + '<p class="dc-proof">' + proof(top) + "</p></article>";
  const cards = shown.map((a, k) => '<article class="dc-mc"><button class="dc-hit" data-see="' + (k + 1) + '" aria-label="Preview ' + esc(a.title) + '">' + cover(a, "sm") + "</button>"
    + '<div class="dc-mid">' + tile(a) + '<span class="ap-t"><b>' + esc(a.title) + "</b><small>" + (a.author ? "By " + esc(a.author) : esc(a.category || "")) + "</small></span>" + acts(k + 1, a) + "</div></article>").join("");
  $("pc-body").innerHTML = (cats.length > 1 ? seg("cat", st.cat, cats) : "") + hero
    + (rest.length ? '<div class="dc-label">More for you</div><div class="dc-grid">' + cards + "</div>" : "")
    + (rest.length > shown.length ? '<button class="dc-more" data-more>Show ' + (rest.length - shown.length) + " more</button>" : "");
  document.querySelectorAll("[data-cat]").forEach((b) => b.onclick = () => { st.cat = b.dataset.cat; st.more = false; render(); });
  document.querySelectorAll("[data-see]").forEach((b) => b.onclick = () => { st.detail = list[Number(b.dataset.see)]; render(); scrollTo(0, 0); });
  document.querySelectorAll("[data-get]").forEach((b) => b.onclick = () => getIt(list[Number(b.dataset.get)]));
  const m = document.querySelector("[data-more]"); if (m) m.onclick = () => { st.more = true; render(); };
  hoverPlay();
  foot("Your apps", "mine");
}

function appPage(a) {
  head(a.title, "Papr Community" + (a.category ? " · " + a.category : ""));
  const steps = media(a, "gallery").slice(0, 3);
  const facts = [["Runs", a.automation], ["Needs", (a.needs || []).join(", ")], ["Works in", a.desktop ? "Papr on your Mac" : "Papr, Claude and the web"], ["Made by", a.author]]
    .filter(([, v]) => v).map(([k, v]) => "<span><em>" + k + "</em>" + esc(v) + "</span>").join("");
  $("pc-body").innerHTML = '<button class="dc-back" data-back>' + GLOBE_INLINE + "Discover</button>"
    + '<div class="dc-id">' + tile(a) + '<span class="ap-t"><b class="dc-name">' + esc(a.title) + '</b><span class="dc-out">' + esc(a.headline || "") + '</span></span><button class="dc-pill dc-solid" data-get>' + getLabel(a) + "</button></div>"
    + '<p class="dc-proof">' + proof(a) + (a.installs && a.author ? " · by " + esc(a.author) : "") + "</p>"
    + cover(a, "lg") + (a.description ? '<p class="dc-desc">' + esc(a.description) + "</p>" : "")
    + (steps.length ? '<div class="dc-label">How it works</div><ol class="dc-steps">' + steps.map((m) => "<li>" + picture(m, a, "st") + (m.alt ? esc(m.alt) : "") + "</li>").join("") + "</ol>" : "")
    + (facts ? '<div class="dc-label">What it needs</div><div class="dc-facts">' + facts + "</div>" : "");
  document.querySelector("[data-back]").onclick = () => { st.detail = null; render(); };
  document.querySelector("[data-get]").onclick = () => getIt(a);
  hoverPlay();
  $("pc-note").textContent = a.have ? "You have this app" : "Get opens it in Papr";
  const b = $("pc-open"); b.hidden = false; b.classList.add("dc-solid"); b.textContent = getLabel(a); b.onclick = () => getIt(a);
  const q = $("pc-exp"); q.hidden = false; q.textContent = "Your apps"; q.classList.add("pc-quiet"); q.onclick = () => { st.detail = null; go("mine"); };
}

/** Motion only on hover: cover videos sit on their poster until pointed at. */
function hoverPlay() {
  document.querySelectorAll(".dc-pic video").forEach((v) => {
    const box = v.closest(".dc-hit") || v.parentElement;
    box.onmouseenter = () => { if (!matchMedia("(prefers-reduced-motion: reduce)").matches) v.play().catch(() => {}); };
    box.onmouseleave = () => { v.pause(); v.currentTime = 0; };
  });
  document.querySelectorAll(".dc-pic img,.dc-pic video").forEach((i) => i.onerror = () => i.remove());
}
`;
