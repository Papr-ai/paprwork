import { describe, it, expect } from "vitest";
import {
  extractBrandFromHtml,
  fetchPublicHtml,
  importBrandFromUrl,
  isPrivateAddress,
} from "../../src/gateway/services/brandImport.js";
import { buildBrandCssVariables, mergeBrandTokens } from "../../src/gateway/services/BrandService.js";
import { normalizeBrandTokens } from "../../src/gateway/services/brandNormalize.js";
import { renderBrandMarkdown } from "../../src/gateway/services/brandMarkdown.js";
import { applyImportedBrand, EMPTY_BRAND_FORM, formToBrand, brandToForm, previewVars } from "../../ui/components/Settings/brandForm";

const PAGE = `<!doctype html><html><head>
<title>Acme Rockets | Fly further</title>
<meta property="og:site_name" content="Acme &amp; Co">
<meta name="theme-color" content="#E0115F">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700&display=swap" rel="stylesheet">
<style>
  body { font-family: "Inter", system-ui, sans-serif; color: #111; background: #fff; }
  .btn { background: #FF8A00; } .tag { color: #ff8a00; } .x { border-color: #eeeeee; }
</style></head><body></body></html>`;

const publicDns = async () => ["93.184.216.34"];

function htmlResponse(body: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(body, { status, headers: { "content-type": "text/html", ...headers } });
}

describe("brand style preset", () => {
  it("normalizes known styles and drops unknown ones", () => {
    expect(normalizeBrandTokens({ style: "Flat" }).style).toBe("flat");
    expect(normalizeBrandTokens({ style: "neon" }).style).toBeUndefined();
  });

  it("glass adds no variables; flat/editorial set surface vars", () => {
    expect(Object.keys(buildBrandCssVariables({ style: "glass" }))).toEqual([]);
    const flat = buildBrandCssVariables({ style: "flat" });
    expect(flat["--brand-blur"]).toBe("0px");
    expect(flat["--brand-shadow"]).toBe("none");
    expect(buildBrandCssVariables({ style: "editorial" })["--brand-radius-md"]).toBe("4px");
  });

  it("app style overrides workspace style; BRAND.md mentions it", () => {
    expect(mergeBrandTokens({ style: "flat" }, { style: "editorial" }).style).toBe("editorial");
    expect(mergeBrandTokens({ style: "flat" }, {}).style).toBe("flat");
    expect(renderBrandMarkdown({ style: "editorial" })).toContain("## Style");
  });

  it("settings form round-trips style and previews it", () => {
    const form = brandToForm({ style: "flat" });
    expect(form.style).toBe("flat");
    expect(formToBrand({ ...form, style: "" }, { style: "flat" }).style).toBeUndefined();
    expect(previewVars(form)["--brand-shadow"]).toBe("none");
  });
});

describe("import brand from website", () => {
  it("extracts name, colors, fonts and logo from HTML", () => {
    const brand = extractBrandFromHtml(PAGE, new URL("https://acme.example/"));
    expect(brand.name).toBe("Acme & Co");
    expect(brand.colors).toEqual({ primary: "#E0115F", accent: "#FF8A00" });
    expect(brand.fonts?.heading).toBe("'Playfair Display', Georgia, serif");
    expect(brand.fonts?.body).toBe("'Inter', system-ui, sans-serif");
    expect(brand.logo?.light).toBe("https://acme.example/apple-touch-icon.png");
  });

  it("ignores pastel tints when picking brand colors", () => {
    const html = `<html><title>T</title><style>.a{background:#FFEBC6}.b{background:#FFEBC6}.c{color:#B2D5FF}.d{color:#5E6AD2}</style></html>`;
    expect(extractBrandFromHtml(html, new URL("https://t.example/")).colors).toEqual({ primary: "#5E6AD2" });
  });

  it("refuses private, loopback and non-https targets", async () => {
    expect(isPrivateAddress("127.0.0.1")).toBe(true);
    expect(isPrivateAddress("10.1.2.3")).toBe(true);
    expect(isPrivateAddress("169.254.169.254")).toBe(true);
    expect(isPrivateAddress("::ffff:192.168.1.1")).toBe(true);
    expect(isPrivateAddress("fd00::1")).toBe(true);
    expect(isPrivateAddress("93.184.216.34")).toBe(false);
    const never = async () => { throw new Error("should not fetch"); };
    await expect(fetchPublicHtml("http://acme.example", never, publicDns)).rejects.toThrow(/https/);
    await expect(fetchPublicHtml("https://127.0.0.1", never, publicDns)).rejects.toThrow(/public/);
    await expect(fetchPublicHtml("https://intranet", never, async () => ["192.168.0.5"])).rejects.toThrow(/public/);
  });

  it("re-checks every redirect hop", async () => {
    const fetcher = async () => htmlResponse("", 302, { location: "https://metadata.internal/" });
    const dnsByHost = async (h: string) => (h === "metadata.internal" ? ["169.254.169.254"] : ["93.184.216.34"]);
    await expect(fetchPublicHtml("https://acme.example", fetcher, dnsByHost)).rejects.toThrow(/public/);
  });

  it("adds https:// and fails clearly when the page has nothing usable", async () => {
    const seen: string[] = [];
    const ok = async (u: string) => { seen.push(u); return htmlResponse(PAGE); };
    const { brand } = await importBrandFromUrl("acme.example", ok, publicDns);
    expect(seen[0]).toBe("https://acme.example/");
    expect(brand.colors?.primary).toBe("#E0115F");
    const empty = async () => htmlResponse("<html><title>x</title></html>");
    await expect(importBrandFromUrl("https://acme.example", empty, publicDns)).rejects.toThrow(/Couldn't find/);
  });

  it("filling the form keeps fields the site didn't give", () => {
    const form = { ...EMPTY_BRAND_FORM, voice: "Plain.", highlight: "#00FEFE" };
    const out = applyImportedBrand(form, { colors: { primary: "#E0115F" } });
    expect(out.primary).toBe("#E0115F");
    expect(out.highlight).toBe("#00FEFE");
    expect(out.voice).toBe("Plain.");
  });
});
