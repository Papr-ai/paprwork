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
    expect(b).toContain("PaprSignInRequiredError");
  });

  it("refreshActiveNamespaceApiKey requires callers to choose", () => {
    expect(body("refreshActiveNamespaceApiKey")).toContain("{ allowCreate: input.allowCreate }");
  });
});
