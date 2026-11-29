/**
 * BRAND.md is generated from the workspace brand so the agent's brand context
 * can never drift from brand.json. Edit the brand in Settings › Brand (or ask
 * Pen), not this file.
 */

import type { BrandTokens } from "../../core/types/brand.js";

export const BRAND_MD_GENERATED_MARKER = "<!-- generated from the workspace brand; edits here are overwritten -->";

const STYLE_LABELS: Record<string, string> = {
  glass: "Glass: translucent surfaces, soft blur, rounded corners (default).",
  flat: "Flat: solid surfaces, no blur or shadows, small corners.",
  editorial: "Editorial: solid surfaces, sharp corners, tighter headings, no shadows.",
};

function line(label: string, value: string | undefined): string | null {
  const v = value?.trim();
  return v ? `- **${label}:** ${v}` : null;
}

export function renderBrandMarkdown(brand: BrandTokens): string {
  const colors = brand.colors ?? {};
  const fonts = brand.fonts ?? {};
  const logo = brand.logo ?? {};
  const sections: string[] = [
    BRAND_MD_GENERATED_MARKER,
    `# ${brand.name?.trim() || "Workspace"} Brand`,
    "Shared by everyone in this workspace. Change it in Settings › Brand or ask Pen.",
  ];

  const colorLines = [
    line("Primary", colors.primary),
    line("Accent", colors.accent),
    line("Highlight", colors.highlight),
    line("Background", colors.background),
    line("Text", colors.text),
  ].filter(Boolean);
  if (colorLines.length) sections.push("## Colors", colorLines.join("\n"));

  const fontLines = [line("Headings", fonts.heading), line("Body", fonts.body)].filter(Boolean);
  if (fontLines.length) sections.push("## Fonts", fontLines.join("\n"));

  const logoLines = [line("Light", logo.light), line("Dark", logo.dark)].filter(Boolean);
  if (logoLines.length) sections.push("## Logo", logoLines.join("\n"));

  if (brand.voice?.trim()) sections.push("## Voice", brand.voice.trim());
  if (brand.style) sections.push("## Style", STYLE_LABELS[brand.style] ?? brand.style);

  sections.push(
    "## Using it in apps",
    "Style with the Liquid Glass tokens (`--accent`, `--accent-2`, `--accent-3`, `--bg`, `--text`, " +
      "`--font-sans`, `--font-heading`). They follow this brand automatically. Never hardcode brand hex values.",
  );
  return `${sections.join("\n\n")}\n`;
}
