/**
 * Workspace brand changes the agent stages, and suggestions the nightly steward leaves.
 *
 * Nothing here writes the workspace brand by itself:
 *  - update_brand stages a change (before/after) and the user applies it from the chat card.
 *  - the sleep-cycle steward adds suggestions; an admin applies or dismisses them in Settings › Brand.
 * Apply re-reads the current brand and lays the change over it, so an edit made elsewhere
 * in the meantime is kept. Undo restores the exact brand that Apply replaced.
 *
 * Stored per desktop in $PAPR_HOME/workspace/brand/changes.json.
 */
import { createHash, randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { getPaprWorkspaceDir } from "../../core/utils/paprRoot.js";
import type { BrandTokens } from "../../core/types/brand.js";
import { BRAND_STYLES } from "../../core/types/brand.js";
import { normalizeBrandTokens } from "./brandNormalize.js";
import { isSafeBrandCssValue } from "./BrandService.js";

/** A partial brand: only the fields to change. An empty string clears a field. */
export interface BrandChangeInput {
  name?: string;
  colors?: Partial<Record<"primary" | "accent" | "highlight" | "background" | "text", string>>;
  fonts?: Partial<Record<"heading" | "body", string>>;
  logo?: Partial<Record<"light" | "dark", string>>;
  voice?: string;
  style?: string;
}

export interface BrandFieldDiff {
  field: string;
  label: string;
  before: string;
  after: string;
}

export interface StagedBrandChange {
  id: string;
  changes: BrandChangeInput;
  reason: string;
  chatId?: string;
  createdAt: string;
  status: "pending" | "applied" | "undone" | "dismissed";
  /** Brand that Apply replaced: what Undo restores. */
  replaced?: BrandTokens;
  appliedAt?: string;
}

export interface BrandSuggestion {
  id: string;
  hash: string;
  changes: BrandChangeInput;
  reason: string;
  evidence: string[];
  createdAt: string;
  status: "open" | "applied" | "dismissed";
}

interface Store {
  changes: StagedBrandChange[];
  suggestions: BrandSuggestion[];
}

const MAX_CHANGES = 50;
const MAX_SUGGESTIONS = 30;

export const BRAND_FIELDS: ReadonlyArray<{ field: string; label: string; kind: "text" | "css" | "logo" | "style" }> = [
  { field: "name", label: "Name", kind: "text" },
  { field: "colors.primary", label: "Primary color", kind: "css" },
  { field: "colors.accent", label: "Accent color", kind: "css" },
  { field: "colors.highlight", label: "Highlight color", kind: "css" },
  { field: "colors.background", label: "Background", kind: "css" },
  { field: "colors.text", label: "Text color", kind: "css" },
  { field: "fonts.heading", label: "Heading font", kind: "css" },
  { field: "fonts.body", label: "Body font", kind: "css" },
  { field: "logo.light", label: "Logo", kind: "logo" },
  { field: "logo.dark", label: "Logo (dark)", kind: "logo" },
  { field: "voice", label: "Voice", kind: "text" },
  { field: "style", label: "Style", kind: "style" },
];

function storePath(): string {
  return path.join(getPaprWorkspaceDir(), "brand", "changes.json");
}

async function readStore(): Promise<Store> {
  try {
    const raw = JSON.parse(await fs.readFile(storePath(), "utf8")) as Partial<Store>;
    return { changes: raw.changes ?? [], suggestions: raw.suggestions ?? [] };
  } catch {
    return { changes: [], suggestions: [] };
  }
}

async function writeStore(store: Store): Promise<void> {
  const file = storePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const trimmed: Store = {
    changes: store.changes.slice(-MAX_CHANGES),
    suggestions: store.suggestions.slice(-MAX_SUGGESTIONS),
  };
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(trimmed, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
}

function getField(brand: BrandTokens, field: string): string {
  const [a, b] = field.split(".");
  const v = b ? (brand as Record<string, Record<string, unknown> | undefined>)[a]?.[b] : (brand as Record<string, unknown>)[a];
  return typeof v === "string" ? v : "";
}

function changeEntries(changes: BrandChangeInput): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const { field } of BRAND_FIELDS) {
    const [a, b] = field.split(".");
    const group = (changes as Record<string, unknown>)[a];
    const v = b ? (group && typeof group === "object" ? (group as Record<string, unknown>)[b] : undefined) : group;
    if (typeof v === "string") out.push([field, v.trim()]);
  }
  return out;
}

/** Why a change can't be used, or null. Same rules the server applies, so a bad value fails here first. */
export function validateBrandChange(changes: BrandChangeInput): string | null {
  const entries = changeEntries(changes);
  if (!entries.length) return "Nothing to change: pass at least one of name, colors, fonts, logo, voice, style.";
  for (const [field, value] of entries) {
    if (!value) continue;
    const kind = BRAND_FIELDS.find((f) => f.field === field)!.kind;
    if (kind === "css" && !isSafeBrandCssValue(value)) return `${field}: "${value.slice(0, 60)}" is not a valid color or font.`;
    if (kind === "logo" && !/^(https:\/\/|brand\/)[^\s<>"']{1,2000}$/.test(value)) return `${field}: use an https:// URL or a brand/ file.`;
    if (kind === "style" && !BRAND_STYLES.includes(value.toLowerCase() as never)) return `style: one of ${BRAND_STYLES.join(", ")}.`;
    if (kind === "text" && value.length > (field === "voice" ? 600 : 120)) return `${field} is too long.`;
  }
  return null;
}

/** Lay a change over a brand. Fields not named stay as they are; "" clears one. */
export function applyBrandChange(base: BrandTokens, changes: BrandChangeInput): BrandTokens {
  const next = JSON.parse(JSON.stringify(base ?? {})) as Record<string, unknown>;
  for (const [field, value] of changeEntries(changes)) {
    const [a, b] = field.split(".");
    const v = field === "style" ? value.toLowerCase() : value;
    if (!b) {
      if (v) next[a] = v; else delete next[a];
      continue;
    }
    const group = { ...((next[a] as Record<string, string>) ?? {}) };
    if (v) group[b] = v; else delete group[b];
    next[a] = group;
  }
  return normalizeBrandTokens(next);
}

export function diffBrand(before: BrandTokens, after: BrandTokens): BrandFieldDiff[] {
  return BRAND_FIELDS.flatMap(({ field, label }) => {
    const a = getField(before, field);
    const b = getField(after, field);
    return a === b ? [] : [{ field, label, before: a, after: b }];
  });
}

function hashChange(changes: BrandChangeInput): string {
  const entries = changeEntries(changes).map(([f, v]) => [f, v.toLowerCase()]).sort();
  return createHash("sha1").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}

export async function stageBrandChange(input: { changes: BrandChangeInput; reason: string; chatId?: string }): Promise<StagedBrandChange> {
  const store = await readStore();
  const staged: StagedBrandChange = {
    id: randomUUID(), changes: input.changes, reason: input.reason.slice(0, 300),
    chatId: input.chatId, createdAt: new Date().toISOString(), status: "pending",
  };
  store.changes.push(staged);
  await writeStore(store);
  return staged;
}

export async function getStagedBrandChange(id: string): Promise<StagedBrandChange | null> {
  return (await readStore()).changes.find((c) => c.id === id) ?? null;
}

type Saver = (brand: BrandTokens) => Promise<{ brand: BrandTokens | null; updatedAt: string | null }>;
type Reader = () => Promise<BrandTokens | null>;

async function defaultSaver(brand: BrandTokens) {
  const { saveWorkspaceBrand } = await import("./brandCloudSync.js");
  return saveWorkspaceBrand(brand);
}
async function defaultReader() {
  const { readLocalBrand, syncWorkspaceBrand } = await import("./brandCloudSync.js");
  await syncWorkspaceBrand().catch(() => undefined);
  return readLocalBrand();
}

/** Apply a staged change for the whole workspace. Admins only (the server enforces it). */
export async function applyStagedBrandChange(id: string, deps: { save?: Saver; read?: Reader } = {}) {
  const store = await readStore();
  const staged = store.changes.find((c) => c.id === id);
  if (!staged) throw new Error("That brand change is gone. Ask Pen to propose it again.");
  if (staged.status === "applied") throw new Error("Already applied.");
  const current = (await (deps.read ?? defaultReader)()) ?? {};
  const next = applyBrandChange(current, staged.changes);
  const saved = await (deps.save ?? defaultSaver)(next);
  Object.assign(staged, { status: "applied", replaced: current, appliedAt: new Date().toISOString() });
  await writeStore(store);
  return { brand: saved.brand ?? next, updatedAt: saved.updatedAt, diff: diffBrand(current, next) };
}

/** Put back the brand a change replaced. */
export async function undoStagedBrandChange(id: string, deps: { save?: Saver } = {}) {
  const store = await readStore();
  const staged = store.changes.find((c) => c.id === id);
  if (!staged || staged.status !== "applied" || !staged.replaced) throw new Error("Nothing to undo for this change.");
  const saved = await (deps.save ?? defaultSaver)(staged.replaced);
  staged.status = "undone";
  await writeStore(store);
  return { brand: saved.brand ?? staged.replaced, updatedAt: saved.updatedAt };
}

/**
 * Leave a suggestion for an admin (nightly steward). Never applied here.
 * A suggestion the user already dismissed or applied is not added again.
 */
export async function addBrandSuggestion(input: { changes: BrandChangeInput; reason: string; evidence?: string[] }) {
  const store = await readStore();
  const hash = hashChange(input.changes);
  const existing = store.suggestions.find((s) => s.hash === hash);
  if (existing) return { suggestion: existing, added: false };
  const suggestion: BrandSuggestion = {
    id: randomUUID(), hash, changes: input.changes, reason: input.reason.slice(0, 300),
    evidence: (input.evidence ?? []).slice(0, 8).map((e) => e.slice(0, 200)),
    createdAt: new Date().toISOString(), status: "open",
  };
  store.suggestions.push(suggestion);
  await writeStore(store);
  return { suggestion, added: true };
}

export async function listBrandSuggestions(current?: BrandTokens | null) {
  const open = (await readStore()).suggestions.filter((s) => s.status === "open");
  const base = current ?? {};
  return open.map((s) => ({ ...s, diff: diffBrand(base, applyBrandChange(base, s.changes)) }))
    .filter((s) => s.diff.length > 0);
}

export async function resolveBrandSuggestion(id: string, action: "apply" | "dismiss", deps: { save?: Saver; read?: Reader } = {}) {
  const store = await readStore();
  const s = store.suggestions.find((x) => x.id === id);
  if (!s || s.status !== "open") throw new Error("That suggestion is no longer open.");
  if (action === "apply") {
    const current = (await (deps.read ?? defaultReader)()) ?? {};
    await (deps.save ?? defaultSaver)(applyBrandChange(current, s.changes));
  }
  s.status = action === "apply" ? "applied" : "dismissed";
  await writeStore(store);
  return { status: s.status };
}
