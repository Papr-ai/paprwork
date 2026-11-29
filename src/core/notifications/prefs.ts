/**
 * Notification settings, per source (Settings → Notifications). Shared by the gateway and the UI.
 * Stored sparse: only what you changed. Everything else follows the defaults, so a better default
 * reaches everyone who never touched it, and Reset just deletes your changes.
 *
 * Per source: allow, sound for its desktop notifications, and for each kind (waiting on you / done)
 * where it appears. Per type: on/off.
 * Settings only ever take things away (no desktop, no dot, kept inside); they never raise a level.
 */
export type Surface = "desktop" | "badge";
export const SURFACES: Surface[] = ["desktop", "badge"];
export type Where = Record<Surface, boolean>;
/** Focus for an owned source (chats, apps): "pen" = Pen promotes what matters (default), "always", or "never". */
export type FocusMode = "pen" | "always" | "never";
export const FOCUS_MODES: FocusMode[] = ["pen", "always", "never"];
const cleanFocus = (v: unknown) => (FOCUS_MODES.includes(v as FocusMode) && v !== "pen" ? (v as FocusMode) : undefined);
export interface SourcePref { allow: boolean; sound: boolean; needs: Where; done: Where; muteUntil?: string; focus: FocusMode }
export interface SourcePrefPatch { allow?: boolean; sound?: boolean; needs?: Partial<Where>; done?: Partial<Where>;
  /** Mute for an hour (from Focus): no desktop notifications and out of Needs you until then. Urgent ignores it. */
  muteUntil?: string;
  /** Owned sources only: whether its waiting items go to Focus. Default "pen". */
  focus?: FocusMode }
export interface NoticePrefs {
  version: 2;
  sources: Record<string, SourcePrefPatch>;
  /** "source/type" → false when that type is off. */
  types: Record<string, boolean>;
  /** Do Not Disturb: no desktop notifications until this time (ISO). Urgent still comes through. */
  pauseUntil?: string;
  /** Message text in desktop notifications. Default: when unlocked. */
  previews?: Previews;
}
export type Previews = "always" | "unlocked" | "never";
export const PREVIEWS: Previews[] = ["always", "unlocked", "never"];
export const previewsOf = (p: NoticePrefs): Previews => p.previews ?? "unlocked";
const cleanPreviews = (v: unknown) => (PREVIEWS.includes(v as Previews) && v !== "unlocked" ? (v as Previews) : undefined);

const BASE: Omit<SourcePref, "focus"> = { allow: true, sound: true, needs: { desktop: true, badge: true }, done: { desktop: false, badge: true } };
/** Finished replies pop while you're away (same as before Stage 2). */
const SOURCE_DEFAULTS: Record<string, SourcePrefPatch> = { chats: { done: { desktop: true } } };

export const DEFAULT_NOTICE_PREFS: NoticePrefs = { version: 2, sources: {}, types: {} };

export function defaultSourcePref(id: string): SourcePref {
  const d = SOURCE_DEFAULTS[id] ?? {};
  return { allow: d.allow ?? BASE.allow, sound: d.sound ?? BASE.sound, needs: { ...BASE.needs, ...d.needs }, done: { ...BASE.done, ...d.done }, focus: "pen" };
}

export function sourcePref(p: NoticePrefs, id: string): SourcePref {
  const d = defaultSourcePref(id), u = p.sources[id] ?? {};
  return { allow: u.allow ?? d.allow, sound: u.sound ?? d.sound, needs: { ...d.needs, ...u.needs }, done: { ...d.done, ...u.done },
    focus: u.focus ?? "pen", ...(u.muteUntil ? { muteUntil: u.muteUntil } : {}) };
}

export const typeKey = (source: string, type: string) => `${source}/${type}`;
export const typeOn = (p: NoticePrefs, source: string, type: string) => p.types[typeKey(source, type)] !== false;

/** Paused right now (Do Not Disturb set in Papr Work). */
export const pausedAt = (p: NoticePrefs, now = Date.now()) => !!p.pauseUntil && Date.parse(p.pauseUntil) > now;
const cleanPause = (v: unknown, now = Date.now()) =>
  typeof v === "string" && Number.isFinite(Date.parse(v)) && Date.parse(v) > now ? new Date(Date.parse(v)).toISOString() : undefined;

const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);
function cleanWhere(raw: unknown): Partial<Where> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>, out: Partial<Where> = {};
  for (const s of SURFACES) if (bool(r[s]) !== undefined) out[s] = r[s] as boolean;
  return Object.keys(out).length ? out : undefined;
}

/** Stage 1 (#711) saved priorityOs / chatDoneOs / apps. Carry the intent over once. */
function fromV1(r: Record<string, unknown>): NoticePrefs {
  const p: NoticePrefs = { version: 2, sources: {}, types: {} };
  const put = (id: string, patch: SourcePrefPatch) => {
    const cur = p.sources[id] ?? {};
    p.sources[id] = { ...cur, ...patch, needs: { ...cur.needs, ...patch.needs }, done: { ...cur.done, ...patch.done } };
  };
  if (r.priorityOs === false) for (const id of ["chats", "apps", "account", "updates"]) put(id, { needs: { desktop: false } });
  if (r.chatDoneOs === false) put("chats", { done: { desktop: false } });
  for (const [id, v] of Object.entries((r.apps ?? {}) as Record<string, unknown>)) {
    if (v === "off") put(`app:${id}`, { allow: false });
    else if (r.priorityOs === false) put(`app:${id}`, { needs: { desktop: false } });
  }
  return p;
}

/** Only known fields with the right types survive; a bad write can't break routing. */
export function cleanPrefs(raw: unknown): NoticePrefs {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.version !== 2) return compactPrefs(fromV1(r));
  const out: NoticePrefs = { version: 2, sources: {}, types: {} };
  for (const [id, v] of Object.entries((r.sources ?? {}) as Record<string, unknown>)) {
    if (!id || !v || typeof v !== "object") continue;
    const s = v as Record<string, unknown>, patch: SourcePrefPatch = {};
    if (bool(s.allow) !== undefined) patch.allow = s.allow as boolean;
    if (bool(s.sound) !== undefined) patch.sound = s.sound as boolean;
    const needs = cleanWhere(s.needs), done = cleanWhere(s.done);
    if (needs) patch.needs = needs;
    if (done) patch.done = done;
    const mute = cleanPause(s.muteUntil);
    if (mute) patch.muteUntil = mute;
    const focus = cleanFocus(s.focus);
    if (focus) patch.focus = focus;
    out.sources[id] = patch;
  }
  for (const [k, v] of Object.entries((r.types ?? {}) as Record<string, unknown>)) if (k.includes("/") && v === false) out.types[k] = false;
  const pause = cleanPause(r.pauseUntil);
  if (pause) out.pauseUntil = pause;
  const pv = cleanPreviews(r.previews);
  if (pv) out.previews = pv;
  return compactPrefs(out);
}

/** Drop anything equal to its default, so it follows future defaults. */
export function compactPrefs(p: NoticePrefs): NoticePrefs {
  const sources: Record<string, SourcePrefPatch> = {};
  for (const [id, s] of Object.entries(p.sources)) {
    const d = defaultSourcePref(id), patch: SourcePrefPatch = {};
    if (s.allow !== undefined && s.allow !== d.allow) patch.allow = s.allow;
    if (s.sound !== undefined && s.sound !== d.sound) patch.sound = s.sound;
    for (const cat of ["needs", "done"] as const) {
      const w: Partial<Where> = {};
      for (const k of SURFACES) if (s[cat]?.[k] !== undefined && s[cat]![k] !== d[cat][k]) w[k] = s[cat]![k];
      if (Object.keys(w).length) patch[cat] = w;
    }
    const mute = cleanPause(s.muteUntil);
    if (mute) patch.muteUntil = mute;
    const focus = cleanFocus(s.focus);
    if (focus) patch.focus = focus;
    if (Object.keys(patch).length) sources[id] = patch;
  }
  const types = Object.fromEntries(Object.entries(p.types).filter(([, v]) => v === false));
  const pause = cleanPause(p.pauseUntil);
  const pv = cleanPreviews(p.previews);
  return { version: 2, sources, types, ...(pause ? { pauseUntil: pause } : {}), ...(pv ? { previews: pv } : {}) };
}

/** Apply a change from Settings on top of what you already changed. Junk is ignored. */
export function mergePrefs(cur: NoticePrefs, patch: unknown): NoticePrefs {
  const r = (patch ?? {}) as Record<string, unknown>;
  const sources = { ...cur.sources };
  for (const [id, v] of Object.entries((r.sources ?? {}) as Record<string, unknown>)) {
    if (!id || !v || typeof v !== "object") continue;
    const raw = v as Record<string, unknown>, c: SourcePrefPatch = { ...sources[id] };
    if (typeof raw.allow === "boolean") c.allow = raw.allow;
    if (typeof raw.sound === "boolean") c.sound = raw.sound;
    for (const cat of ["needs", "done"] as const) {
      const w = cleanWhere(raw[cat]);
      if (w) c[cat] = { ...c[cat], ...w };
    }
    // muteUntil: a time mutes this source until then; null unmutes.
    if (raw.muteUntil === null) delete c.muteUntil;
    else if (raw.muteUntil !== undefined) { const m = cleanPause(raw.muteUntil); if (m) c.muteUntil = m; }
    if (FOCUS_MODES.includes(raw.focus as FocusMode)) c.focus = raw.focus as FocusMode;
    sources[id] = c;
  }
  const types = { ...cur.types };
  for (const [k, v] of Object.entries((r.types ?? {}) as Record<string, unknown>)) {
    if (!k.includes("/") || typeof v !== "boolean") continue;
    if (v) delete types[k]; else types[k] = false;
  }
  // pauseUntil: a time pauses desktop notifications until then; null resumes.
  const pauseUntil = "pauseUntil" in r ? (r.pauseUntil === null ? undefined : cleanPause(r.pauseUntil) ?? cur.pauseUntil) : cur.pauseUntil;
  const previews = "previews" in r ? (PREVIEWS.includes(r.previews as Previews) ? (r.previews as Previews) : cur.previews) : cur.previews;
  return compactPrefs({ version: 2, sources, types, ...(pauseUntil ? { pauseUntil } : {}), ...(previews ? { previews } : {}) });
}

/** An app's shortcut over its kind chips. For me: only what waits on you; updates stay inside the app. */
export type AppPreset = "all" | "forMe" | "off";
export function appPreset(p: NoticePrefs, src: { id: string; types: { id: string; cat: "needs" | "done" }[] }): AppPreset | null {
  if (!sourcePref(p, src.id).allow) return "off";
  const on = (t: { id: string }) => typeOn(p, src.id, t.id);
  if (src.types.every(on)) return "all";
  const needs = src.types.filter((t) => t.cat === "needs"), done = src.types.filter((t) => t.cat === "done");
  return needs.length && done.length && needs.every(on) && !done.some(on) ? "forMe" : null;
}
export function appPresetPatch(src: { id: string; types: { id: string; cat: "needs" | "done" }[] }, v: AppPreset) {
  if (v === "off") return { sources: { [src.id]: { allow: false } } };
  return { sources: { [src.id]: { allow: true } }, types: Object.fromEntries(src.types.map((t) => [typeKey(src.id, t.id), v === "all" || t.cat === "needs"])) };
}
