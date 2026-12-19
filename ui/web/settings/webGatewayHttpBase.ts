/** apps.papr.ai Settings: the Settings screens' REST calls go to the host's /settings-api. */
export function getGatewayHttpBase(): string {
  return "/settings-api";
}

/** The website has no desktop gateway (no localhost proxy for app previews). */
export function isDesktopGatewayBase(): boolean {
  return false;
}
