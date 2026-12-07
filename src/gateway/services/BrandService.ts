/**
 * BrandService — load and merge global + per-app brand tokens for mini-apps.
 *
 * Global: $PAPR_HOME/workspace/brand.json + BRAND.md + brand/ assets
 * Per-app: $PAPR_HOME/apps/{appId}/brand.json + brand/ assets
 * ($PAPR_HOME resolves to the active org/namespace workspace via getPaprRoot().)
 */

import { promises as fs } from "fs";
import { getPaprAppsRoot, getPaprWorkspaceDir } from "../../core/utils/paprRoot.js";
import path from "path";
import type {
  BrandColors,
  BrandFonts,
  BrandLogo,
  BrandTokens,
} from "../../core/types/brand.js";
import { EMPTY_BRAND_TOKENS } from "../../core/types/brand.js";
import { normalizeBrandTokens } from "./brandNormalize.js";

export type { BrandTokens } from "../../core/types/brand.js";

export interface ResolvedBrand extends BrandTokens {
  /** CSS custom properties ready for injection into mini-app HTML */
  cssVariables: Record<string, string>;
}

function workspaceDir(): string {
  return getPaprWorkspaceDir();
}

function appsDir(): string {
  return getPaprAppsRoot();
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function mergeStringField(
  base: string | undefined,
  override: string | undefined,
): string | undefined {
  return isNonEmpty(override) ? override.trim() : base;
}

function mergeColors(
  base: BrandColors | undefined,
  override: BrandColors | undefined,
): BrandColors | undefined {
  if (!base && !override) {
    return undefined;
  }
  return {
    primary: mergeStringField(base?.primary, override?.primary),
    accent: mergeStringField(base?.accent, override?.accent),
    highlight: mergeStringField(base?.highlight, override?.highlight),
    background: mergeStringField(base?.background, override?.background),
    text: mergeStringField(base?.text, override?.text),
  };
}

function mergeFonts(
  base: BrandFonts | undefined,
  override: BrandFonts | undefined,
): BrandFonts | undefined {
  if (!base && !override) {
    return undefined;
  }
  return {
    heading: mergeStringField(base?.heading, override?.heading),
    body: mergeStringField(base?.body, override?.body),
  };
}

function mergeLogo(
  base: BrandLogo | undefined,
  override: BrandLogo | undefined,
): BrandLogo | undefined {
  if (!base && !override) {
    return undefined;
  }
  return {
    light: mergeStringField(base?.light, override?.light),
    dark: mergeStringField(base?.dark, override?.dark),
  };
}

/** Merge app-specific brand over global defaults (app wins per field). */
export function mergeBrandTokens(
  globalBrand: BrandTokens,
  appBrand: BrandTokens | null,
): BrandTokens {
  if (!appBrand) {
    return { ...globalBrand };
  }

  return {
    name: mergeStringField(globalBrand.name, appBrand.name) ?? globalBrand.name,
    colors: mergeColors(globalBrand.colors, appBrand.colors),
    fonts: mergeFonts(globalBrand.fonts, appBrand.fonts),
    logo: mergeLogo(globalBrand.logo, appBrand.logo),
    voice: mergeStringField(globalBrand.voice, appBrand.voice) ?? globalBrand.voice,
    style: appBrand.style ?? globalBrand.style,
    sources: [
      ...(globalBrand.sources ?? []),
      ...(appBrand.sources ?? []),
    ],
  };
}

function stripEmptyBrandFields(tokens: BrandTokens): BrandTokens {
  const result: BrandTokens = {};

  if (isNonEmpty(tokens.name)) {
    result.name = tokens.name.trim();
  }

  const colors = tokens.colors;
  if (colors) {
    const cleaned: BrandColors = {};
    if (isNonEmpty(colors.primary)) cleaned.primary = colors.primary.trim();
    if (isNonEmpty(colors.accent)) cleaned.accent = colors.accent.trim();
    if (isNonEmpty(colors.highlight)) cleaned.highlight = colors.highlight.trim();
    if (isNonEmpty(colors.background)) cleaned.background = colors.background.trim();
    if (isNonEmpty(colors.text)) cleaned.text = colors.text.trim();
    if (Object.keys(cleaned).length > 0) {
      result.colors = cleaned;
    }
  }

  const fonts = tokens.fonts;
  if (fonts) {
    const cleaned: BrandFonts = {};
    if (isNonEmpty(fonts.heading)) cleaned.heading = fonts.heading.trim();
    if (isNonEmpty(fonts.body)) cleaned.body = fonts.body.trim();
    if (Object.keys(cleaned).length > 0) {
      result.fonts = cleaned;
    }
  }

  const logo = tokens.logo;
  if (logo) {
    const cleaned: BrandLogo = {};
    if (isNonEmpty(logo.light)) cleaned.light = logo.light.trim();
    if (isNonEmpty(logo.dark)) cleaned.dark = logo.dark.trim();
    if (Object.keys(cleaned).length > 0) {
      result.logo = cleaned;
    }
  }

  if (isNonEmpty(tokens.voice)) {
    result.voice = tokens.voice.trim();
  }

  if (tokens.style) {
    result.style = tokens.style;
  }

  if (tokens.sources && tokens.sources.length > 0) {
    result.sources = tokens.sources;
  }

  return result;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readBrandJsonFile(filePath: string): Promise<BrandTokens | null> {
  if (!(await fileExists(filePath))) {
    return null;
  }

  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = normalizeBrandTokens(JSON.parse(raw) as unknown);
    const cleaned = stripEmptyBrandFields(parsed);
    return Object.keys(cleaned).length > 0 ? cleaned : null;
  } catch {
    return null;
  }
}

/**
 * Brand values are user/agent-written and land inside a <style> tag, so only
 * allow characters that can appear in colors and font stacks. Anything that
 * could close the tag or start a new rule (<, >, {, }, ;, \\, @) is dropped.
 */
const SAFE_CSS_VALUE = /^[#(),.%\w\s"'-]{1,200}$/;

export function isSafeBrandCssValue(value: string): boolean {
  return SAFE_CSS_VALUE.test(value) && !/\/\*|url\s*\(|expression\s*\(/i.test(value);
}

export function buildBrandCssVariables(brand: BrandTokens): Record<string, string> {
  const raw = buildRawBrandCssVariables(brand);
  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isSafeBrandCssValue(value)) vars[key] = value;
  }
  return vars;
}

/**
 * Surface variables per style preset. base.css reads these with the glass
 * look as fallback, so "glass" adds nothing.
 */
export const BRAND_STYLE_VARS: Record<string, Record<string, string>> = {
  glass: {},
  flat: {
    "--brand-blur": "0px",
    "--brand-radius-sm": "6px",
    "--brand-radius-md": "8px",
    "--brand-radius-lg": "10px",
    "--brand-surface-alpha": "1",
    "--brand-shadow": "none",
  },
  editorial: {
    "--brand-blur": "0px",
    "--brand-radius-sm": "2px",
    "--brand-radius-md": "4px",
    "--brand-radius-lg": "4px",
    "--brand-surface-alpha": "1",
    "--brand-shadow": "none",
    "--brand-heading-weight": "600",
    "--brand-heading-tracking": "-0.02em",
  },
};

type Rgb = [number, number, number];

function hexToRgb(color: string): Rgb | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return null;
  const hex = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const toHex = (rgb: Rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;

/**
 * Text color that stays readable on a brand color: dark on light fills (yellow,
 * mint), white otherwise. Picks whichever has the higher WCAG contrast ratio.
 * Only hex colors (#rgb / #rrggbb); anything else returns null and callers keep
 * their default.
 */
export function readableTextOn(color: string): string | null {
  const rgb = hexToRgb(color);
  if (!rgb) return null;
  return contrastRatio(rgb, [29, 29, 31]) > contrastRatio(rgb, [255, 255, 255]) ? "#1d1d1f" : "#ffffff";
}

/**
 * The brand color nudged toward black (light surfaces) or white (dark surfaces)
 * just enough to read as text on that surface (WCAG AA, 4.5:1). Colors that
 * already pass come back unchanged. Null for non-hex input.
 */
export function brandColorReadableOn(color: string, surface: string, minRatio = 4.5): string | null {
  const c = hexToRgb(color);
  const bg = hexToRgb(surface);
  if (!c || !bg) return null;
  const target: Rgb = luminance(bg) > 0.4 ? [0, 0, 0] : [255, 255, 255];
  for (let step = 0; step <= 20; step++) {
    const t = step / 20;
    const mixed = c.map((v, i) => Math.round(v + (target[i] - v) * t)) as Rgb;
    if (contrastRatio(mixed, bg) >= minRatio) return toHex(mixed);
  }
  return toHex(target);
}

/** Typical app surfaces the brand color sits on as text (links). */
const LIGHT_SURFACE = "#ffffff";
const DARK_SURFACE = "#1c1c1e";

function buildRawBrandCssVariables(brand: BrandTokens): Record<string, string> {
  const vars: Record<string, string> = {};
  const colors = brand.colors;

  if (colors?.primary) {
    vars["--brand-primary"] = colors.primary;
    const onPrimary = readableTextOn(colors.primary);
    if (onPrimary) vars["--brand-on-primary"] = onPrimary;
    // Brand color as text (links): readable on light and on dark surfaces.
    const onLight = brandColorReadableOn(colors.primary, LIGHT_SURFACE);
    const onDark = brandColorReadableOn(colors.primary, DARK_SURFACE);
    if (onLight) vars["--brand-primary-on-light"] = onLight;
    if (onDark) vars["--brand-primary-on-dark"] = onDark;
  }
  if (colors?.accent) vars["--brand-accent"] = colors.accent;
  if (colors?.highlight) vars["--brand-highlight"] = colors.highlight;
  if (colors?.background) vars["--brand-background"] = colors.background;
  if (colors?.text) vars["--brand-text"] = colors.text;

  const fonts = brand.fonts;
  if (fonts?.heading) vars["--brand-font-heading"] = fonts.heading;
  if (fonts?.body) vars["--brand-font-body"] = fonts.body;

  // Style preset: only non-default looks emit variables; glass keeps base.css defaults.
  Object.assign(vars, BRAND_STYLE_VARS[brand.style ?? "glass"] ?? {});

  return vars;
}

export function buildBrandStyleTag(cssVariables: Record<string, string>): string {
  if (Object.keys(cssVariables).length === 0) {
    return "";
  }

  const declarations = Object.entries(cssVariables)
    .map(([key, value]) => `  ${key}: ${value};`)
    .join("\n");

  return `<style data-paprwork-brand>
:root {
${declarations}
}
</style>`;
}

/** Resolve logo paths to gateway URLs mini-apps can fetch. */
export function resolveBrandLogoUrls(
  brand: BrandTokens,
  appId?: string,
): BrandTokens {
  const logo = brand.logo;
  if (!logo) {
    return brand;
  }

  const query = appId ? `?appId=${encodeURIComponent(appId)}` : "";

  const resolveOne = (value: string | undefined): string | undefined => {
    if (!isNonEmpty(value)) {
      return undefined;
    }
    if (value.startsWith("http://") || value.startsWith("https://") || value.startsWith("data:")) {
      return value;
    }
    const filename = path.basename(value);
    return `/api/brand/assets/${encodeURIComponent(filename)}${query}`;
  };

  return {
    ...brand,
    logo: {
      light: resolveOne(logo.light),
      dark: resolveOne(logo.dark),
    },
  };
}

export class BrandService {
  getWorkspaceDir(): string {
    return workspaceDir();
  }

  getGlobalBrandJsonPath(): string {
    return path.join(workspaceDir(), "brand.json");
  }

  getAppBrandJsonPath(appId: string): string {
    return path.join(appsDir(), appId, "brand.json");
  }

  async loadGlobalBrand(): Promise<BrandTokens> {
    const loaded = await readBrandJsonFile(this.getGlobalBrandJsonPath());
    return loaded ?? { ...EMPTY_BRAND_TOKENS };
  }

  async loadAppBrand(appId: string): Promise<BrandTokens | null> {
    return readBrandJsonFile(this.getAppBrandJsonPath(appId));
  }

  async loadMergedBrand(appId?: string): Promise<ResolvedBrand> {
    const globalBrand = await this.loadGlobalBrand();
    const appBrand = appId ? await this.loadAppBrand(appId) : null;
    const merged = mergeBrandTokens(globalBrand, appBrand);
    const cssVariables = buildBrandCssVariables(merged);

    return {
      ...resolveBrandLogoUrls(merged, appId),
      cssVariables,
    };
  }

  /**
   * Resolve a brand asset file on disk (app brand/ first, then workspace brand/).
   */
  async resolveAssetPath(
    filename: string,
    appId?: string,
  ): Promise<string | null> {
    const safeName = path.basename(filename);
    if (!safeName || safeName !== filename) {
      return null;
    }

    const candidates: string[] = [];
    if (appId) {
      candidates.push(path.join(appsDir(), appId, "brand", safeName));
    }
    candidates.push(path.join(workspaceDir(), "brand", safeName));

    for (const candidate of candidates) {
      if (await fileExists(candidate)) {
        return candidate;
      }
    }

    return null;
  }
}

let brandServiceInstance: BrandService | null = null;

export function getBrandService(): BrandService {
  if (!brandServiceInstance) {
    brandServiceInstance = new BrandService();
  }
  return brandServiceInstance;
}
