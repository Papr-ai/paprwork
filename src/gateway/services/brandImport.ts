/**
 * Suggest a brand from a public website (Settings › Brand › Import from website).
 *
 * Reads the page's HTML only (no scripts, no stylesheets fetched): name from
 * og:site_name / <title>, primary color from <meta name="theme-color"> or the
 * most-used non-gray hex in inline CSS, fonts from font-family declarations and
 * Google Fonts links, logo from og:image / apple-touch-icon / icon.
 * Returns a suggestion; nothing is saved until an admin presses Save.
 *
 * SSRF: https only, every hop's host is resolved and private / loopback /
 * link-local addresses are refused; redirects are followed manually (max 3);
 * body capped at 1.5 MB, 8 s timeout.
 */

import { promises as dns } from "dns";
import net from "net";
import type { BrandTokens } from "../../core/types/brand.js";
import { isSafeBrandCssValue } from "./BrandService.js";

const MAX_BYTES = 1_500_000;
const TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
type Resolver = (host: string) => Promise<string[]>;

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
  return v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

const defaultResolver: Resolver = async (host) =>
  (await dns.lookup(host, { all: true })).map((r) => r.address);

async function assertPublicHttps(raw: string, resolve: Resolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Enter a full website address, like https://example.com");
  }
  if (url.protocol !== "https:") throw new Error("Only https:// websites can be imported");
  if (url.username || url.password) throw new Error("Links with passwords aren't allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [host] : await resolve(host).catch(() => []);
  if (addrs.length === 0) throw new Error("Couldn't find that website");
  if (addrs.some(isPrivateAddress)) throw new Error("That address isn't a public website");
  return url;
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_BYTES));
}

export async function fetchPublicHtml(
  raw: string,
  fetcher: Fetcher = fetch,
  resolve: Resolver = defaultResolver,
): Promise<{ html: string; url: URL }> {
  let current = raw;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const url = await assertPublicHttps(current, resolve);
    const res = await fetcher(url.toString(), {
      method: "GET",
      redirect: "manual",
      headers: { Accept: "text/html", "User-Agent": "PaprworkBrandImport/1.0" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location") as string, url).toString();
      continue;
    }
    if (!res.ok) throw new Error(`The website answered ${res.status}`);
    return { html: await readCapped(res), url };
  }
  throw new Error("Too many redirects");
}

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? (m[2] ?? m[3] ?? m[4])?.trim() : undefined;
}

function metaContent(html: string, key: string): string | undefined {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const k = (attr(tag, "property") ?? attr(tag, "name") ?? "").toLowerCase();
    if (k === key) return attr(tag, "content");
  }
  return undefined;
}

function decodeEntities(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
}

function normalizeHex(hex: string): string | undefined {
  let h = hex.replace("#", "").toLowerCase();
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  return /^[0-9a-f]{6}$/.test(h) ? `#${h.toUpperCase()}` : undefined;
}

/** Saturation-ish: skip whites, blacks and grays, which every site uses. */
function isColorful(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  // Skip pastels too (backgrounds, tints): a brand color has real saturation and some depth.
  return max - min > 40 && max > 40 && min < 170;
}

function rankColors(html: string): string[] {
  const css = [
    ...(html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? []),
    ...(html.match(/\bstyle\s*=\s*"[^"]*"/gi) ?? []),
  ].join("\n");
  const counts = new Map<string, number>();
  for (const m of css.matchAll(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const hex = normalizeHex(m[0]);
    if (hex && isColorful(hex)) counts.set(hex, (counts.get(hex) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([h]) => h);
}

const GENERIC_FONTS = /^(inherit|initial|unset|sans-serif|serif|monospace|system-ui|-apple-system|blinkmacsystemfont|cursive|var\(.*)$/i;

function rankFonts(html: string): string[] {
  const found: string[] = [];
  for (const m of html.matchAll(/fonts\.googleapis\.com\/css2?\?family=([^"'&>:]+)/gi)) {
    found.push(decodeURIComponent(m[1].replace(/\+/g, " ")));
  }
  for (const m of html.matchAll(/font-family\s*:\s*([^;}<]+)/gi)) {
    const first = m[1].split(",")[0].trim().replace(/^["']/, "").split(/["'&]/)[0].trim();
    if (first && !GENERIC_FONTS.test(first)) found.push(first);
  }
  return [...new Set(found)];
}

function fontStack(name: string): string | undefined {
  const stack = /mono/i.test(name) ? `'${name}', ui-monospace, monospace`
    : /serif|georgia|times|garamond|playfair|merriweather|lora/i.test(name) && !/sans/i.test(name)
      ? `'${name}', Georgia, serif` : `'${name}', system-ui, sans-serif`;
  return isSafeBrandCssValue(stack) ? stack : undefined;
}

function pickLogo(html: string, base: URL): string | undefined {
  const links = html.match(/<link\b[^>]*>/gi) ?? [];
  const byRel = (re: RegExp) => links.find((l) => re.test(attr(l, "rel") ?? ""));
  const href =
    attr(byRel(/apple-touch-icon/i) ?? "", "href") ??
    metaContent(html, "og:image") ??
    attr(byRel(/\bicon\b/i) ?? "", "href");
  if (!href) return undefined;
  try {
    const abs = new URL(decodeEntities(href), base);
    return abs.protocol === "https:" && abs.toString().length <= 2048 ? abs.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Pure: HTML → brand suggestion. Only fields we're fairly sure about. */
export function extractBrandFromHtml(html: string, pageUrl: URL): BrandTokens {
  const result: BrandTokens = {};
  const title = html.match(/<title[^>]*>([^<]{1,300})<\/title>/i)?.[1];
  const name = metaContent(html, "og:site_name") ?? (title ? title.split(/\s[|\-–—·:]\s/)[0] : undefined);
  if (name) result.name = decodeEntities(name).slice(0, 200);

  const theme = normalizeHex(metaContent(html, "theme-color") ?? "");
  const ranked = rankColors(html);
  const colors = [...new Set([theme && isColorful(theme) ? theme : undefined, ...ranked].filter(Boolean))] as string[];
  if (colors[0]) result.colors = { primary: colors[0], ...(colors[1] ? { accent: colors[1] } : {}) };

  const fonts = rankFonts(html).map(fontStack).filter(Boolean) as string[];
  if (fonts[0]) result.fonts = { heading: fonts[0], body: fonts[1] ?? fonts[0] };

  const logo = pickLogo(html, pageUrl);
  if (logo) result.logo = { light: logo };

  return result;
}

export async function importBrandFromUrl(
  raw: string,
  fetcher?: Fetcher,
  resolve?: Resolver,
): Promise<{ brand: BrandTokens; url: string }> {
  const input = /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
  const { html, url } = await fetchPublicHtml(input, fetcher, resolve);
  const brand = extractBrandFromHtml(html, url);
  if (!brand.colors && !brand.fonts && !brand.logo) {
    throw new Error("Couldn't find colors, fonts or a logo on that page");
  }
  return { brand, url: url.toString() };
}
