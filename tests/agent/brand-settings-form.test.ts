import { describe, it, expect } from "vitest";
import {
  EMPTY_BRAND_FORM,
  brandToForm,
  formIsDirty,
  formToBrand,
  previewVars,
  validateBrandForm,
} from "../../ui/components/Settings/brandForm";

const BRAND = {
  name: "Papr",
  colors: { primary: "#0161E0", highlight: "#00FEFE", background: "#FAFAFA" },
  fonts: { heading: "Inter, system-ui, sans-serif" },
  logo: { light: "brand/logo.svg" },
  voice: "Plain and direct.",
  sources: [{ date: "2026-11-29", note: "setup" }],
};

describe("Settings › Brand form", () => {
  it("round-trips a brand and keeps fields the page doesn't edit", () => {
    const form = brandToForm(BRAND);
    expect(form.primary).toBe("#0161E0");
    expect(form.highlight).toBe("#00FEFE");
    const out = formToBrand({ ...form, accent: "#FF8A00" }, BRAND) as typeof BRAND & { colors: Record<string, string> };
    expect(out.colors).toEqual({ primary: "#0161E0", accent: "#FF8A00", highlight: "#00FEFE", background: "#FAFAFA" });
    expect(out.sources).toEqual(BRAND.sources);
    expect(out.logo).toEqual({ light: "brand/logo.svg" });
  });

  it("drops cleared fields instead of saving empty strings", () => {
    const out = formToBrand({ ...brandToForm(BRAND), highlight: "", heading: "" }, BRAND) as {
      colors: Record<string, string>; fonts: Record<string, string>;
    };
    expect(out.colors.highlight).toBeUndefined();
    expect(out.fonts).toEqual({});
  });

  it("empty form is valid (Papr look)", () => {
    expect(validateBrandForm(EMPTY_BRAND_FORM)).toEqual({});
  });

  it("rejects bad colors, unsafe fonts and odd logo links", () => {
    const errors = validateBrandForm({
      ...EMPTY_BRAND_FORM,
      primary: "blue",
      accent: "#12345",
      heading: "x;}</style><script>",
      logoLight: "javascript:alert(1)",
    });
    expect(Object.keys(errors).sort()).toEqual(["accent", "heading", "logoLight", "primary"]);
  });

  it("dirty tracking ignores whitespace", () => {
    const a = brandToForm(BRAND);
    expect(formIsDirty(a, { ...a, name: " Papr " })).toBe(false);
    expect(formIsDirty(a, { ...a, primary: "#000000" })).toBe(true);
  });

  it("preview falls back to Papr colors and ignores invalid input", () => {
    expect(previewVars(EMPTY_BRAND_FORM)["--brand-primary"]).toBe("#0161E0");
    const v = previewVars({ ...EMPTY_BRAND_FORM, primary: "#E0115F", accent: "nope" });
    expect(v["--brand-primary"]).toBe("#E0115F");
    expect(v["--brand-accent"]).toBe("#4f46e5");
    expect(v["--brand-highlight"]).toBe("#4f46e5");
  });
});

describe("Settings › Brand gateway URL", () => {
  it("uses the shared gateway base, not a hardcoded port", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("ui/components/Settings/BrandTab.tsx", "utf8");
    expect(src).not.toContain("localhost:18789");
    expect(src).toContain("getGatewayHttpBase()");
  });
});
