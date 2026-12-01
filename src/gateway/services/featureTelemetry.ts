/**
 * One-line feature events from the gateway (desktop). Never throws, never blocks:
 * telemetry is fire-and-forget and is off when the user turned it off.
 */
export function trackFeature(event: string, properties: Record<string, string | number | boolean | undefined> = {}): void {
  const props = Object.fromEntries(Object.entries(properties).filter(([, v]) => v !== undefined));
  void import("./gatewayTelemetry.js")
    .then(({ getGatewayTelemetry }) => getGatewayTelemetry().trackFireAndForget(event, props))
    .catch(() => undefined);
}
