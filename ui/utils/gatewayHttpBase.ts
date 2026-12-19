/**
 * HTTP base URL for the local Gateway (REST routes like /api/app-agent/*).
 * On apps.papr.ai this module is swapped for web/settings/webGatewayHttpBase.ts ("/settings-api"),
 * so anything that builds its URL from here works in both places.
 */
export function getGatewayHttpBase(): string {
  const env = typeof import.meta !== "undefined" ? import.meta.env : undefined;
  if (env?.DEV || env?.VITE_GATEWAY_PORT) {
    return `http://${env.VITE_GATEWAY_HOST || "localhost"}:${env.VITE_GATEWAY_PORT || "18789"}`;
  }
  return "http://localhost:18789";
}

/** True when the gateway is the desktop's (an absolute http URL), not the website's /settings-api. */
export function isDesktopGatewayBase(base = getGatewayHttpBase()): boolean {
  return /^https?:\/\//.test(base);
}
