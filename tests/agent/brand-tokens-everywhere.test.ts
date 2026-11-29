import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  buildBrandCssVariables,
  buildBrandStyleTag,
  isSafeBrandCssValue,
  mergeBrandTokens,
} from "../../src/gateway/services/BrandService.js";
import { normalizeBrandTokens } from "../../src/gateway/services/brandNormalize.js";

const baseCss = fs.readFileSync(
  path.resolve(__dirname, "../../src/resources/app-templates/liquid-glass-base.css"),
  "utf8",
);

describe("brand tokens reach the Liquid Glass base", () => {
  it("maps design tokens onto --brand-* with Papr fallbacks", () => {
    expect(baseCss).toContain("--accent: var(--brand-primary, #0161E0)");
    expect(baseCss).toContain("--accent-2: var(--brand-accent,");
    expect(baseCss).toContain("--accent-3: var(--brand-highlight,");
    expect(baseCss).toContain("--bg: var(--brand-background, #ffffff)");
    expect(baseCss).toContain("--text: var(--brand-text, #14161a)");
    expect(baseCss).toContain("--font-sans: var(--brand-font-body,");
    expect(baseCss).toContain("--font-heading: var(--brand-font-heading,");
  });

  it("does not brand the dark-mode background/text (keeps dark mode readable)", () => {
    const dark = baseCss.slice(baseCss.indexOf("prefers-color-scheme: dark")).slice(0, 600);
    // Style presets may change surfaces in dark mode; colors must stay readable.
    expect(dark).not.toMatch(/--(bg|text|muted):[^;]*--brand-/);
  });
});

describe("highlight color", () => {
  it("normalizes, merges and emits --brand-highlight", () => {
    const g = normalizeBrandTokens({ colors: { primary: "#0161E0", highlight: "#00FEFE" } });
    expect(g.colors?.highlight).toBe("#00FEFE");
    const merged = mergeBrandTokens(g, { colors: { highlight: "#FF00AA" } });
    expect(buildBrandCssVariables(merged)["--brand-highlight"]).toBe("#FF00AA");
  });
});

describe("brand CSS values are safe inside <style>", () => {
  it("accepts colors and font stacks", () => {
    for (const v of ["#0161E0", "rgb(1, 97, 224)", "hsl(210 99% 44%)", '"Inter", system-ui, sans-serif', "'SF Pro Display', -apple-system"]) {
      expect(isSafeBrandCssValue(v)).toBe(true);
    }
  });

  it("drops values that could break out of the style tag", () => {
    const vars = buildBrandCssVariables({
      colors: { primary: "red;}</style><script>alert(1)</script>", accent: "#0CCDFF", text: "url(https://x/y)" },
      fonts: { body: "Inter /* x */" },
    });
    expect(vars["--brand-primary"]).toBeUndefined();
    expect(vars["--brand-text"]).toBeUndefined();
    expect(vars["--brand-font-body"]).toBeUndefined();
    expect(vars["--brand-accent"]).toBe("#0CCDFF");
    expect(buildBrandStyleTag(vars)).not.toContain("</style><");
  });
});
