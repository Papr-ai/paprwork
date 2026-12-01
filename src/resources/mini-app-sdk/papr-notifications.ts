/**
 * <papr-notifications>: a bell for published apps (apps.papr.ai). Shows the signed-in visitor's
 * notifications from this app, a count of what's new, and your buttons on action items.
 *
 *   import { papr } from '/__papr__/papr-sdk.ts';   // registers the element
 *   <header>… <papr-notifications></papr-notifications></header>
 *
 * A button press reaches papr.onNotificationAction (same as Focus in Papr Work). Done clears it for
 * this visitor. Inside Papr Work the bell hides itself: Focus and the app's dot already show these.
 * Signed out, it hides too (there's no one to address).
 */
import { deliverLocalAction, NOTICES_CHANGED } from "./papr-notify.ts";

interface WebNotice { key: string; kind: string; type: string; level: string; title: string; body?: string | null; due?: string | null;
  state: string; createdAt?: string; source: { id: string; name: string }; actions?: { label: string; intent: string }[] }

const CSS = `:host{position:relative;display:inline-block;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:inherit}
:host([hidden]){display:none}
.b{position:relative;width:34px;height:34px;border-radius:10px;border:0;background:transparent;color:inherit;cursor:pointer;display:grid;place-items:center}
.b:hover{background:rgba(127,127,127,.12)}.b svg{width:18px;height:18px}
.n{position:absolute;top:3px;right:3px;min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:#0a66e8;color:#fff;font-size:10px;font-weight:600;display:grid;place-items:center}
.p{position:absolute;right:0;top:40px;width:min(340px,92vw);max-height:420px;overflow:auto;border-radius:14px;padding:6px;z-index:2147483000;
background:var(--papr-bell-bg,#fff);color:var(--papr-bell-fg,#111);box-shadow:0 18px 50px rgba(0,0,0,.22),0 0 0 1px rgba(0,0,0,.06)}
@media (prefers-color-scheme:dark){.p{background:var(--papr-bell-bg,#1c1c1e);color:var(--papr-bell-fg,#eee);box-shadow:0 18px 50px rgba(0,0,0,.5),0 0 0 1px rgba(255,255,255,.08)}}
.h{padding:8px 10px 6px;font-weight:600}.e{padding:18px 10px;opacity:.6;text-align:center}
.i{padding:9px 10px;border-radius:10px;display:grid;gap:3px}.i+.i{border-top:1px solid rgba(127,127,127,.15)}
.t{display:flex;gap:7px;align-items:baseline}.d{flex:none;width:7px;height:7px;border-radius:50%;background:#1a9f4a;transform:translateY(-1px)}
.d.blue{background:#0a66e8}.s{opacity:.65;font-size:12px}.a{display:flex;gap:6px;margin-top:5px;flex-wrap:wrap}
.a button{font:inherit;font-size:12px;padding:4px 10px;border-radius:7px;border:1px solid rgba(127,127,127,.3);background:transparent;color:inherit;cursor:pointer}
.a button.go{background:#0a66e8;border-color:#0a66e8;color:#fff}`;
const BELL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>`;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** The app's own key back from `app:{appId}:{kind}:{key}`. */
export const appKeyOf = (n: Pick<WebNotice, "key" | "kind" | "source">) => {
  const pre = `app:${n.source.id}:${n.kind}:`;
  return n.key.startsWith(pre) ? n.key.slice(pre.length) : n.key;
};
const isNew = (n: WebNotice) => n.state === "open" || (n.type === "condition" && n.state !== "done");

// Defined only where there's a DOM (papr-sdk is also imported by tests and workers).
const Base = (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) as typeof HTMLElement;
class PaprNotifications extends Base {
  private items: WebNotice[] = [];
  private open = false;
  private timer = 0;
  private root = this.attachShadow({ mode: "open" });
  private refresh = () => void this.load();

  connectedCallback(): void {
    const inPapr = !!(globalThis as { paprAPI?: unknown }).paprAPI;
    if (inPapr) { this.hidden = true; return; }
    window.addEventListener(NOTICES_CHANGED, this.refresh);
    document.addEventListener("visibilitychange", this.refresh);
    this.timer = window.setInterval(() => { if (document.visibilityState === "visible") this.refresh(); }, 60_000);
    this.root.addEventListener("click", (e) => void this.onClick(e));
    document.addEventListener("click", this.outside);
    void this.load();
  }

  disconnectedCallback(): void {
    window.removeEventListener(NOTICES_CHANGED, this.refresh);
    document.removeEventListener("visibilitychange", this.refresh);
    document.removeEventListener("click", this.outside);
    clearInterval(this.timer);
  }

  private outside = (e: Event) => { if (this.open && !e.composedPath().includes(this)) { this.open = false; this.render(); } };

  async load(): Promise<void> {
    const res = await fetch("/api/notify/list").catch(() => null);
    if (!res || res.status === 401 || res.status === 403) { this.hidden = true; return; }
    const json = (await res.json().catch(() => ({}))) as { notices?: WebNotice[] };
    if (!res.ok) return;
    this.hidden = false;
    this.items = (json.notices ?? []).sort((a, b) => Number(b.type === "condition") - Number(a.type === "condition") || String(b.createdAt).localeCompare(String(a.createdAt)));
    this.render();
  }

  private mark(keys: string[], state: "seen" | "done"): Promise<unknown> {
    return fetch("/api/notify/mark", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keys, state }) }).catch(() => null);
  }

  private async onClick(e: Event): Promise<void> {
    const el = (e.target as HTMLElement).closest("button");
    if (!el) return;
    if (el.classList.contains("b")) {
      this.open = !this.open;
      this.render();
      // Opening the bell is looking: FYIs are seen (they drop off the count); action items stay.
      const fresh = this.items.filter((n) => n.state === "open" && n.type === "event").map((n) => n.key);
      if (this.open && fresh.length) { await this.mark(fresh, "seen"); this.items.forEach((n) => { if (fresh.includes(n.key)) n.state = "seen"; }); this.render(); }
      return;
    }
    const n = this.items.find((x) => x.key === el.dataset.key);
    if (!n) return;
    const action = el.dataset.act!;
    if (action === "done") {
      await this.mark([n.key], "done");
      this.items = this.items.filter((x) => x !== n);
      this.render();
    }
    deliverLocalAction({ key: appKeyOf(n), kind: n.kind, action });
  }

  private render(): void {
    const count = this.items.filter(isNew).length;
    const row = (n: WebNotice) => {
      const buttons = n.type === "condition" ? (n.actions ?? []).filter((a) => a.intent.startsWith("app:")) : [];
      return `<div class="i"><div class="t"><i class="d${n.type === "condition" ? " blue" : ""}"></i><b>${esc(n.title)}</b></div>
        ${n.body ? `<div class="s">${esc(n.body)}</div>` : ""}${n.due ? `<div class="s">Due ${esc(n.due)}</div>` : ""}
        <div class="a">${buttons.map((a, i) => `<button class="${i ? "" : "go"}" data-key="${esc(n.key)}" data-act="${esc(a.intent.slice(4))}">${esc(a.label)}</button>`).join("")}
        <button data-key="${esc(n.key)}" data-act="done">Done</button></div></div>`;
    };
    this.root.innerHTML = `<style>${CSS}</style><button class="b" aria-label="Notifications${count ? `, ${count} new` : ""}" aria-expanded="${this.open}">${BELL}${count ? `<span class="n">${count > 9 ? "9+" : count}</span>` : ""}</button>
      ${this.open ? `<div class="p" role="dialog" aria-label="Notifications"><div class="h">Notifications</div>${this.items.length ? this.items.map(row).join("") : `<div class="e">Nothing yet</div>`}</div>` : ""}`;
  }
}

if (typeof customElements !== "undefined" && !customElements.get("papr-notifications")) {
  customElements.define("papr-notifications", PaprNotifications);
}
