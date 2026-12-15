import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A revoked key must only be replaced by a person signing in or switching
// workspace, never by a background path (startup sync, 401 recovery).
const src = readFileSync("src/electron/ipc/paprLogin.ts", "utf8");

function body(fn: string): string {
  const start = src.indexOf(`async function ${fn}(`);
  expect(start, fn).toBeGreaterThan(-1);
  const next = src.indexOf("\nasync function ", start + 10);
  const nextExport = src.indexOf("\nexport async function ", start + 10);
  const end = Math.min(...[next, nextExport].filter((i) => i > 0));
  return src.slice(start, end);
}

describe("Papr API key minting needs a sign-in", () => {
  it("background ensure path never allows creating a key", () => {
    expect(body("ensureActiveNamespaceApiKeyInternal")).toContain("allowCreate: false");
  });

  it("resolveOrgApiKey refuses to mint when allowCreate is false", () => {
    const b = body("resolveOrgApiKey");
    const guard = b.indexOf("options.allowCreate === false");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(b.indexOf("createApiKey("));
    expect(b).toContain("signInRequired(");
  });

  it("an ended session on a background path asks for sign-in, not a silent null", () => {
    const b = body("refreshActiveNamespaceApiKey");
    expect(b).toMatch(/if \(!auth\) \{\s*if \(!input\.allowCreate\)/);
    expect(b).toContain("throw signInRequired(");
  });

  it("a failed session refresh surfaces PAPR_SIGN_IN_REQUIRED", () => {
    const b = body("parseGraphQLWithRefresh");
    expect(b).toContain("refreshSessionToken(");
    expect(b).toContain("throw signInRequired(");
  });

  it("every sign-in-required error also tells main, so a running app shows the notice", () => {
    expect(src).not.toContain("throw new PaprSignInRequiredError(");
    const helper = src.slice(src.indexOf("function signInRequired("), src.indexOf("function signInRequired(") + 400);
    expect(helper).toContain("signInRequiredListener?.()");
    expect(helper).toContain("return new PaprSignInRequiredError(message)");
    expect(src).toContain("signInRequiredListener = options?.onSignInRequired");
  });

  it("main wires the notice and throttles repeats, and a sign-in re-arms it", () => {
    const main = readFileSync("src/electron/index.cjs", "utf8");
    expect(main).toContain("onSignInRequired: () => notifyPaprSignInRequired()");
    expect(main).toMatch(/now - lastPaprSignInNoticeAt < PAPR_SIGN_IN_NOTICE_THROTTLE_MS\) return/);
    expect(main).toMatch(/lastPaprSignInNoticeAt = 0;\s*if \(gatewayProcess\?\.connected\) gatewayProcess\.send\(\{ type: "PAPR_SIGNED_IN" \}\)/);
  });

  it("only an Auth0 rejection (not a 5xx) asks for sign-in", () => {
    const b = body("parseGraphQLWithRefresh");
    expect(b).toContain("instanceof SessionRefreshRejectedError)) throw refreshError");
    const once = body("refreshSessionTokenOnce");
    expect(once).toContain("isAuth0RefreshRejection(response.status, errorData)");
    expect(once).toContain("rejected ? SessionRefreshRejectedError : Error");
  });

  it("parallel session refreshes share one Auth0 call", () => {
    expect(src).toMatch(/if \(!refreshInFlight\) \{\s*refreshInFlight = refreshSessionTokenOnce\(/);
  });

  it("namespace key lookup only returns active keys", () => {
    expect(src).toMatch(/GET_NAMESPACE_API_KEYS = `[\s\S]*?is_active: \{ equalTo: true \}/);
  });

  it("refreshActiveNamespaceApiKey requires callers to choose", () => {
    expect(body("refreshActiveNamespaceApiKey")).toContain("{ allowCreate: input.allowCreate }");
  });
});
