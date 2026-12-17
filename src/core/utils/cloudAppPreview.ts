/**
 * Link preview / Open Graph helpers for cloud mini-apps.
 */

import {
  buildDefaultCloudAppDescription,
  humanizeCloudAppSlug, isDefaultCloudAppDescription } from "./cloudAppMetadata.js";

/** Product name for apps.papr.ai link previews (matches Electron productName). */
export const CLOUD_APP_SITE_NAME = "Papr Work";

export interface CloudAppPreviewMeta {
  title: string;
  description: string;
  /** Publisher one-liner; the gate shows it instead of the long description. */
  headline?: string;
  canonicalUrl: string;
  iconUrl: string;
  imageUrl: string;
  siteName: string;
}

const LINK_PREVIEW_CRAWLER_PATTERN =
  /bot|crawler|spider|preview|slack|discord|facebook|twitter|linkedin|telegram|whatsapp|applebot|embedly|iframely|vkshare|reddit/i;

export function isLinkPreviewCrawler(userAgent: string | undefined): boolean {
  if (!userAgent) return false;
  return LINK_PREVIEW_CRAWLER_PATTERN.test(userAgent);
}

export function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function buildPreviewMetaFromSlug(
  slug: string,
  canonicalUrl: string,
  iconUrl: string,
  imageUrl: string,
): CloudAppPreviewMeta {
  const title = humanizeCloudAppSlug(slug);
  return {
    title,
    description: buildDefaultCloudAppDescription(title),
    canonicalUrl,
    iconUrl,
    imageUrl,
    siteName: CLOUD_APP_SITE_NAME,
  };
}

export function buildPreviewHeadTags(meta: CloudAppPreviewMeta): string {
  const title = escapeHtmlAttribute(meta.title);
  const description = escapeHtmlAttribute(meta.description);
  const canonicalUrl = escapeHtmlAttribute(meta.canonicalUrl);
  const iconUrl = escapeHtmlAttribute(meta.iconUrl);
  const imageUrl = escapeHtmlAttribute(meta.imageUrl);
  const siteName = escapeHtmlAttribute(meta.siteName);

  return [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}">`,
    `<link rel="icon" href="${iconUrl}">`,
    `<link rel="apple-touch-icon" href="${iconUrl}">`,
    // Installable as its own desktop/Dock app (Chrome/Edge "Install" in the address bar).
    // use-credentials so signed-in visitors get repo metadata (title/description).
    `<link rel="manifest" href="${escapeHtmlAttribute(buildWebAppManifestUrl(meta))}" crossorigin="use-credentials">`,
    `<meta name="theme-color" content="${CLOUD_APP_THEME_COLOR}">`,
    `<meta name="apple-mobile-web-app-capable" content="yes">`,
    `<meta name="apple-mobile-web-app-title" content="${title}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${siteName}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:url" content="${canonicalUrl}">`,
    `<meta property="og:image" content="${imageUrl}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    `<meta name="twitter:image" content="${imageUrl}">`,
  ].join("\n  ");
}

/** Browser chrome color for installed (standalone) mini-app windows. */
export const CLOUD_APP_THEME_COLOR = "#ffffff";

export const CLOUD_APP_MANIFEST_PATH = "manifest.webmanifest";

/** `{canonical}/manifest.webmanifest`, keeping a share token so link visitors can install. */
export function buildWebAppManifestUrl(meta: Pick<CloudAppPreviewMeta, "canonicalUrl" | "iconUrl">): string {
  const base = meta.canonicalUrl.endsWith("/") ? meta.canonicalUrl : `${meta.canonicalUrl}/`;
  const token = shareTokenFromUrl(meta.iconUrl);
  return token ? `${base}${CLOUD_APP_MANIFEST_PATH}?t=${encodeURIComponent(token)}` : `${base}${CLOUD_APP_MANIFEST_PATH}`;
}

function withQuery(url: string, key: string, value: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;
}

function shareTokenFromUrl(url: string): string | null {
  try {
    return new URL(url).searchParams.get("t");
  } catch {
    return null;
  }
}

/** Short name for the Dock / taskbar label (Chrome truncates around 12 chars). */
export function shortAppName(title: string): string {
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean.length <= 12) return clean;
  const firstPart = clean.split(/\s[·|—–-]\s|:\s/)[0]?.trim() ?? clean;
  return firstPart.length <= 24 ? firstPart : `${firstPart.slice(0, 23).trimEnd()}…`;
}

/**
 * Per-app Web App Manifest. Each published app is its own installable app:
 * scope = the app's root, so installs of different apps never collide.
 */
export function buildWebAppManifest(meta: CloudAppPreviewMeta): Record<string, unknown> {
  const root = new URL(meta.canonicalUrl);
  const scope = root.pathname.endsWith("/") ? root.pathname : `${root.pathname}/`;
  const token = shareTokenFromUrl(meta.iconUrl);
  const startUrl = token ? `${scope}?t=${encodeURIComponent(token)}` : scope;
  return {
    id: scope,
    name: meta.title,
    short_name: shortAppName(meta.title),
    description: meta.description,
    start_url: startUrl,
    scope,
    display: "standalone",
    display_override: ["window-controls-overlay", "standalone"],
    background_color: CLOUD_APP_THEME_COLOR,
    theme_color: CLOUD_APP_THEME_COLOR,
    icons: [
      { src: withQuery(meta.iconUrl, "size", "192"), sizes: "192x192", type: "image/png", purpose: "any" },
      { src: meta.iconUrl, sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
}

export function injectPreviewHeadTags(html: string, headTags: string): string {
  if (html.includes("<head>")) {
    return html.replace("<head>", `<head>\n  ${headTags}`);
  }
  if (html.includes("<head ")) {
    return html.replace(/<head\s[^>]*>/, (match) => `${match}\n  ${headTags}`);
  }
  return html;
}

export const CLOUD_APP_SIGN_IN_HEADLINE = "Sign in is required to access this app.";
export const CLOUD_APP_LOGIN_BUTTON_LABEL = "Sign in";
export const CLOUD_APP_SIGNUP_BUTTON_LABEL = "Create Papr account";
export const CLOUD_APP_SIGNUP_LINK_LABEL = "Create account";
export const CLOUD_APP_IDENTIFIER_PLACEHOLDER = "Phone number or email";
export const CLOUD_APP_CONTINUE_LABEL = "Continue";
export const CLOUD_APP_OTHER_SIGN_IN_LABEL = "Sign in with Google, Microsoft, or Apple";
export const CLOUD_APP_LOGIN_VIA_NOTE =
  "We'll text you a code, or ask for your password.";

/** Cloud App Host Auth0 entry — `mode=signup` opens Auth0 registration. */
export function buildCloudAuthLoginUrl(
  returnTo: string,
  mode: "login" | "signup" | "phone" = "login",
): string {
  const params = new URLSearchParams({ returnTo });
  if (mode !== "login") {
    params.set("mode", mode);
  }
  return `/auth/login?${params.toString()}`;
}

/** returnTo carried by a /auth/login?returnTo=… URL (for the one-box form). */
function returnToFromLoginUrl(loginUrl: string): string {
  const query = loginUrl.split("?")[1] ?? "";
  return new URLSearchParams(query).get("returnTo") ?? "/";
}

/** Papr mark (same gradient as the Discover top bar). */
const PAPR_LOGO_MARK = `<svg viewBox="0 0 105 124" width="18" height="22" fill="none" aria-hidden="true"><path d="M28 101.5C-11.5 158 7 51 43.4 60.5c55.9 14.6 71.8-39.7 40.3-52.2C40.3-8.9 52 65 28 101.5Z" stroke="url(#gpl)" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/><defs><linearGradient id="gpl" x1="17.2" y1="89.4" x2="68.9" y2="35.8" gradientUnits="userSpaceOnUse"><stop stop-color="#0060E0"/><stop offset=".6" stop-color="#00ACFA"/><stop offset="1" stop-color="#0BCDFF"/></linearGradient></defs></svg>`;

/** Provider marks for the "other sign-in" button (official brand colors; Apple follows text color). */
const SSO_PROVIDER_LOGOS = `<span class="sso-logos" aria-hidden="true"><svg viewBox="0 0 48 48" width="18" height="18"><path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3c-1.6 4.7-6.1 8-11.3 8-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.6C34 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.6C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2A11.9 11.9 0 0 1 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3a12 12 0 0 1-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg><svg viewBox="0 0 21 21" width="16" height="16"><rect x="1" y="1" width="9" height="9" fill="#F25022"/><rect x="11" y="1" width="9" height="9" fill="#7FBA00"/><rect x="1" y="11" width="9" height="9" fill="#00A4EF"/><rect x="11" y="11" width="9" height="9" fill="#FFB900"/></svg><svg class="sso-apple" viewBox="0 0 24 24" width="17" height="17"><path fill="currentColor" d="M12.15 6.9c-.95 0-2.42-1.08-3.96-1.04-2.04.03-3.91 1.18-4.96 3.01-2.12 3.68-.55 9.1 1.52 12.09 1.01 1.45 2.2 3.09 3.79 3.04 1.52-.07 2.09-.99 3.93-.99 1.83 0 2.35.99 3.96.95 1.64-.03 2.68-1.48 3.68-2.95 1.16-1.69 1.64-3.33 1.66-3.42-.04-.01-3.18-1.22-3.22-4.86-.03-3.04 2.48-4.49 2.6-4.56-1.43-2.09-3.62-2.32-4.39-2.38-2-.16-3.68 1.09-4.61 1.09zM15.53 3.83c.84-1.01 1.4-2.43 1.25-3.83-1.21.05-2.66.8-3.53 1.82-.78.9-1.45 2.34-1.27 3.71 1.34.1 2.71-.69 3.55-1.7"/></svg></span>`;

export interface PreviewLandingOptions {
  loginUrl?: string;
  signupUrl?: string;
  showLoginButton?: boolean;
  headline?: string;
  /** Inline SVG from the published app repo (preferred over iconUrl on the gate page). */
  iconSvg?: string;
}

export function buildPreviewLandingHtml(
  meta: CloudAppPreviewMeta,
  message: string,
  options?: PreviewLandingOptions,
): string {
  const headTags = buildPreviewHeadTags(meta);
  const title = escapeHtmlAttribute(meta.title);
  // Headline (one line) beats the long description; a generated placeholder shows nothing.
  const blurb = meta.headline?.trim()
    || (isDefaultCloudAppDescription(meta.title, meta.description) ? "" : meta.description);
  const description = escapeHtmlAttribute(blurb);
  const safeMessage = escapeHtmlAttribute(message.trim());
  const gateHeadline = escapeHtmlAttribute(options?.headline ?? CLOUD_APP_SIGN_IN_HEADLINE);
  const showLoginButton = options?.showLoginButton !== false;
  const loginUrl = options?.loginUrl
    ? escapeHtmlAttribute(options.loginUrl)
    : null;
  const signupUrl = options?.signupUrl
    ? escapeHtmlAttribute(options.signupUrl)
    : null;
  const returnTo = loginUrl ? escapeHtmlAttribute(returnToFromLoginUrl(options!.loginUrl!)) : "";
  const iconUrl = escapeHtmlAttribute(meta.iconUrl);
  // Same glyph as the Discover app page: the app's logo inside the Papr glass droplet.
  const iconMarkup = options?.iconSvg?.trim().startsWith("<svg")
    ? `<span class="app-icon drop" aria-hidden="true">${options.iconSvg.trim()}</span>`
    : `<span class="app-icon drop app-icon--img" aria-hidden="true" style="--icon:url('${iconUrl.replace(/'/g, "%27")}')">${PAPR_LOGO_MARK}</span>`;
  const detailBlock = safeMessage
    ? `<p class="gate-detail">${safeMessage}</p>`
    : "";
  const loginBlock =
    showLoginButton && loginUrl
      ? `<div class="gate-actions">
        <form class="gate-form" method="post" action="/auth/login" target="_blank">
          <input type="hidden" name="returnTo" value="${returnTo}">
          <input class="gate-input" name="identifier" type="text" inputmode="email" autocomplete="username" autocapitalize="off" spellcheck="false" required maxlength="254" placeholder="${CLOUD_APP_IDENTIFIER_PLACEHOLDER}" aria-label="${CLOUD_APP_IDENTIFIER_PLACEHOLDER}">
          <button class="btn btn--primary" type="submit">${CLOUD_APP_CONTINUE_LABEL}</button>
        </form>
        <div class="gate-or" role="separator"><span>or</span></div>
        <a class="btn btn--secondary" href="${loginUrl}" target="_blank" rel="noopener noreferrer" aria-label="${CLOUD_APP_OTHER_SIGN_IN_LABEL}"><span>Sign in with</span>${SSO_PROVIDER_LOGOS}</a>
      </div>
      <p class="gate-via">${CLOUD_APP_LOGIN_VIA_NOTE}${
        signupUrl
          ? ` <a class="gate-link" href="${signupUrl}" target="_blank" rel="noopener noreferrer">${CLOUD_APP_SIGNUP_LINK_LABEL}</a>`
          : ""
      }</p>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  ${headTags}
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    :root { color-scheme: light dark; --bg:#f5f5f7; --card:#fff; --tx:#1d1d1f; --tx2:#6e6e73; --tx3:#8e8e93; --line:rgba(10,16,32,.08); --acc:var(--brand-primary, #0060e0); --link:var(--brand-primary-on-light, #0060e0); --chip:rgba(0,0,0,.06); --drop:url(/discover/_/drop-light.png); --ink:rgba(55,65,88,.78); }
    @media (prefers-color-scheme: dark) { :root { --bg:#0b0c10; --card:#16171c; --tx:#f5f5f7; --tx2:#a1a1a6; --tx3:#8e8e93; --line:rgba(255,255,255,.09); --acc:var(--brand-primary, #3b8bff); --link:var(--brand-primary-on-dark, #3b8bff); --chip:rgba(255,255,255,.09); --drop:url(/discover/_/drop-dark.png); --ink:rgba(210,218,232,.9); } }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; background: var(--bg); color: var(--tx); font: 15px/1.4 -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
    a { color: inherit; text-decoration: none; }
    .top { display: flex; align-items: center; padding: 12px clamp(16px,4vw,40px); }
    .logo { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; font-size: 17px; letter-spacing: -.02em; }
    main { flex: 1; display: grid; place-items: center; padding: 48px 16px; }
    .gate { width: min(440px, 100%); display: grid; justify-items: center; text-align: center; padding: 40px 32px 32px; border-radius: 26px; background: var(--card); box-shadow: 0 0 0 1px var(--line), 0 18px 50px rgba(10,16,32,.08); animation: pop .3s cubic-bezier(.2,.8,.2,1) both; }
    .app-brand { display: grid; justify-items: center; gap: 16px; }
    .app-icon { width: 88px; height: 88px; display: grid; place-items: center; border-radius: 50%; overflow: hidden; }
    .drop { background: var(--drop) center/cover no-repeat, radial-gradient(circle at 35% 30%, #fff, color-mix(in srgb, var(--acc) 10%, var(--card))); box-shadow: 0 8px 24px rgba(1,50,120,.12); color: var(--ink); }
    .drop svg { width: 46%; height: 46%; display: block; }
    .app-icon--img { position: relative; }
    .app-icon--img::after { content: ""; position: absolute; inset: 0; border-radius: 50%; background: var(--icon) center/cover no-repeat; }
    h1 { margin: 0; font-size: 30px; font-weight: 700; letter-spacing: -.028em; line-height: 1.1; }
    .app-description { margin: 10px auto 0; max-width: 360px; font-size: 15px; line-height: 1.5; color: var(--tx2); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .gate-status { margin: 24px 0 0; padding-top: 22px; width: 100%; border-top: 1px solid var(--line); font-size: 15px; font-weight: 650; color: var(--tx); line-height: 1.4; }
    .gate-detail { margin: 6px 0 0; color: var(--tx2); line-height: 1.5; font-size: 14px; }
    .gate-actions { margin-top: 20px; width: 100%; display: grid; gap: 10px; }
    .btn { height: 44px; border: 0; cursor: pointer; font-family: inherit; display: inline-flex; align-items: center; justify-content: center; padding: 0 24px; border-radius: 12px; font-size: 15px; font-weight: 600; transition: filter .15s, transform .15s, background .15s; }
    .btn:active { transform: scale(.98); }
    .btn--primary { color: var(--brand-on-primary, #fff); background: var(--acc); }
    .btn--primary:hover { filter: brightness(1.1); }
    .btn--secondary { gap: 12px; color: var(--tx); background: var(--chip); }
    .sso-logos { display: inline-flex; align-items: center; gap: 10px; flex: none; }
    .sso-logos svg { display: block; }
    .sso-apple { color: var(--tx); margin-top: -2px; }
    .btn--secondary:hover { background: color-mix(in srgb, var(--tx) 10%, transparent); }
    .btn:focus-visible { outline: 2px solid var(--acc); outline-offset: 2px; }
    .gate-form { display: grid; gap: 10px; }
    .gate-or { display: flex; align-items: center; gap: 12px; margin: 4px 0; font-size: 12.5px; color: var(--tx3); }
    .gate-or::before, .gate-or::after { content: ""; flex: 1; height: 1px; background: var(--line); }
    .gate-input { height: 44px; padding: 0 14px; border-radius: 12px; border: 1px solid var(--line); background: var(--bg); color: var(--tx); font: inherit; font-size: 16px; text-align: center; }
    .gate-input:focus { outline: 2px solid var(--acc); outline-offset: 1px; border-color: transparent; }
    .gate-link { color: var(--link); font-weight: 600; white-space: nowrap; }
    .gate-via { margin: 14px 0 0; font-size: 12.5px; color: var(--tx3); line-height: 1.45; }
    .foot { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 0 16px 24px; font-size: 12.5px; color: var(--tx3); }
    .foot-papr { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; color: var(--tx2); }
    .foot-papr svg { width: 12px; height: 14px; display: block; flex: none; }
    .foot a:hover { color: var(--tx); }
    @keyframes pop { from { opacity: 0; transform: translateY(8px) scale(.99); } }
    @media (max-width: 480px) { .gate { padding: 32px 20px 24px; border-radius: 22px; } h1 { font-size: 26px; } }
    @media (prefers-reduced-motion: reduce) { .gate { animation: none; } }
  </style>
</head>
<body>
  <main>
    <section class="gate">
      <div class="app-brand">
        ${iconMarkup}
        <div>
          <h1>${title}</h1>
          ${description ? `<p class="app-description">${description}</p>` : ""}
        </div>
      </div>
      <p class="gate-status">${gateHeadline}</p>
      ${detailBlock}
      ${loginBlock}
    </section>
  </main>
  <footer class="foot">Built on <a class="foot-papr" href="https://papr.ai" target="_blank" rel="noopener noreferrer">${PAPR_LOGO_MARK}<span>Papr</span></a></footer>
  <script>
    // Sign-in opens a new tab only when this gate is framed (desktop preview, cards):
    // Auth0 refuses to load in an iframe. In a normal browser tab, stay in this tab.
    if (window.top === window.self) {
      document.querySelectorAll(".gate [target=_blank]").forEach(function (el) { el.removeAttribute("target"); });
    }
  </script>
</body>
</html>`;
}
