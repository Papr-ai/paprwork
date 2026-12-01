/**
 * Settings › Brand form model. Pure helpers (no React) so they're unit-testable.
 * Mirrors the CSS allowlist on the gateway and memory server: anything that
 * could break out of the injected <style> tag is rejected before saving.
 */

export interface BrandFormValue {
  name: string;
  primary: string;
  accent: string;
  highlight: string;
  heading: string;
  body: string;
  logoLight: string;
  logoDark: string;
  voice: string;
  style: string;
}

export interface WorkspaceBrandResponse {
  brand: Record<string, unknown> | null;
  canEdit: boolean;
  updatedAt: string | null;
  source: "cloud" | "local";
}

export const EMPTY_BRAND_FORM: BrandFormValue = {
  name: "", primary: "", accent: "", highlight: "",
  heading: "", body: "", logoLight: "", logoDark: "", voice: "", style: "",
};

export const STYLE_CHOICES = [
  { value: "", label: "Glass", hint: "Translucent, soft blur, rounded (default)" },
  { value: "flat", label: "Flat", hint: "Solid surfaces, no blur or shadows" },
  { value: "editorial", label: "Editorial", hint: "Solid, sharp corners, tight headings" },
] as const;

/** Mirrors BRAND_STYLE_VARS in the gateway's BrandService. */
const STYLE_VARS: Record<string, Record<string, string>> = {
  flat: { "--brand-radius": "8px", "--brand-shadow": "none", "--brand-blur": "0px" },
  editorial: { "--brand-radius": "4px", "--brand-shadow": "none", "--brand-blur": "0px", "--brand-heading-tracking": "-0.02em" },
};

/** Papr look used when a field is empty (matches liquid-glass-base.css fallbacks). */
export const PAPR_DEFAULTS = { primary: "#0161E0", accent: "#4f46e5", highlight: "#4f46e5" };

export const FONT_CHOICES = [
  { label: "System (default)", value: "" },
  { label: "Inter", value: "Inter, system-ui, sans-serif" },
  { label: "Georgia (serif)", value: "Georgia, 'Times New Roman', serif" },
  { label: "Helvetica", value: "'Helvetica Neue', Helvetica, Arial, sans-serif" },
  { label: "Monospace", value: "ui-monospace, 'SF Mono', Menlo, monospace" },
];

const SAFE_CSS = /^[#(),.%\w\s"'-]{1,200}$/;
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function isSafeCss(value: string): boolean {
  return SAFE_CSS.test(value) && !/\/\*|url\s*\(|expression\s*\(/i.test(value);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function group(brand: Record<string, unknown> | null, key: string): Record<string, unknown> {
  const g = brand?.[key];
  return g && typeof g === "object" ? (g as Record<string, unknown>) : {};
}

export function brandToForm(brand: Record<string, unknown> | null): BrandFormValue {
  const colors = group(brand, "colors");
  const fonts = group(brand, "fonts");
  const logo = group(brand, "logo");
  return {
    name: str(brand?.name),
    primary: str(colors.primary),
    accent: str(colors.accent),
    highlight: str(colors.highlight),
    heading: str(fonts.heading),
    body: str(fonts.body),
    logoLight: str(logo.light),
    logoDark: str(logo.dark),
    voice: str(brand?.voice),
    style: str(brand?.style) === "glass" ? "" : str(brand?.style),
  };
}

/**
 * Form → brand object for PUT /api/brand/workspace. Keeps fields this page
 * doesn't edit (background, text, sources) from the current brand.
 */
export function formToBrand(
  form: BrandFormValue,
  current: Record<string, unknown> | null,
): Record<string, unknown> {
  const t = (v: string) => v.trim();
  const pick = (o: Record<string, string>) =>
    Object.fromEntries(Object.entries(o).filter(([, v]) => v));
  return {
    ...(current ?? {}),
    name: t(form.name),
    colors: pick({
      ...(group(current, "colors") as Record<string, string>),
      primary: t(form.primary),
      accent: t(form.accent),
      highlight: t(form.highlight),
    }),
    fonts: pick({ heading: t(form.heading), body: t(form.body) }),
    logo: pick({ light: t(form.logoLight), dark: t(form.logoDark) }),
    voice: t(form.voice),
    style: form.style || undefined,
  };
}

/** Field → message. Empty fields are fine (they fall back to the Papr look). */
export function validateBrandForm(form: BrandFormValue): Partial<Record<keyof BrandFormValue, string>> {
  const errors: Partial<Record<keyof BrandFormValue, string>> = {};
  for (const key of ["primary", "accent", "highlight"] as const) {
    const v = form[key].trim();
    if (v && !HEX.test(v)) errors[key] = "Use a hex color like #0161E0";
  }
  for (const key of ["heading", "body"] as const) {
    const v = form[key].trim();
    if (v && !isSafeCss(v)) errors[key] = "Font names only";
  }
  for (const key of ["logoLight", "logoDark"] as const) {
    const v = form[key].trim();
    if (v && !/^(https:\/\/|brand\/|data:image\/)/.test(v)) {
      errors[key] = "Use an https:// link or a file in workspace/brand/";
    }
    if (v.length > 2048) errors[key] = "Too long";
  }
  if (form.name.length > 200) errors.name = "Keep it under 200 characters";
  if (form.voice.length > 1000) errors.voice = "Keep it under 1,000 characters";
  return errors;
}

export function formIsDirty(a: BrandFormValue, b: BrandFormValue): boolean {
  return (Object.keys(a) as Array<keyof BrandFormValue>).some((k) => a[k].trim() !== b[k].trim());
}

/** CSS variables for the live preview: the same names the gateway injects. */
export function previewVars(form: BrandFormValue): Record<string, string> {
  const ok = (v: string) => (HEX.test(v.trim()) ? v.trim() : "");
  const font = (v: string) => (v.trim() && isSafeCss(v.trim()) ? v.trim() : "");
  const primary = ok(form.primary) || PAPR_DEFAULTS.primary;
  const accent = ok(form.accent) || PAPR_DEFAULTS.accent;
  return {
    "--brand-primary": primary,
    "--brand-accent": accent,
    "--brand-highlight": ok(form.highlight) || accent,
    "--brand-font-heading": font(form.heading) || "inherit",
    "--brand-font-body": font(form.body) || "inherit",
    ...(STYLE_VARS[form.style] ?? {}),
  };
}

/** Fill the form from an import suggestion. Only overwrites fields the site gave us. */
export function applyImportedBrand(form: BrandFormValue, imported: Record<string, unknown>): BrandFormValue {
  const next = brandToForm(imported);
  const out = { ...form };
  for (const key of Object.keys(next) as Array<keyof BrandFormValue>) {
    if (next[key]) out[key] = next[key];
  }
  return out;
}
