import { execFileSync } from "node:child_process";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  enablePostQuantumTls,
  POST_QUANTUM_GROUP,
  PREFERRED_TLS_GROUPS,
} from "./postQuantumTls.js";

function fakeTls(createSecureContext: () => unknown) {
  return { DEFAULT_ECDH_CURVE: "auto", createSecureContext } as never as Pick<
    typeof tls,
    "createSecureContext"
  > & { DEFAULT_ECDH_CURVE: string };
}

describe("enablePostQuantumTls", () => {
  afterEach(() => {
    delete process.env.PAPR_DISABLE_PQ_TLS;
  });

  it("prefers ML-KEM and keeps classical fallbacks", () => {
    const mod = fakeTls(() => ({}));
    expect(enablePostQuantumTls(mod)).toEqual({ enabled: true, groups: PREFERRED_TLS_GROUPS });
    expect(mod.DEFAULT_ECDH_CURVE.split(":")).toEqual([POST_QUANTUM_GROUP, "X25519", "P-256", "P-384"]);
  });

  it("leaves the default untouched when the TLS library lacks ML-KEM", () => {
    const mod = fakeTls(() => {
      throw new Error("Failed to set ECDH curve");
    });
    const result = enablePostQuantumTls(mod);
    expect(result.enabled).toBe(false);
    expect(mod.DEFAULT_ECDH_CURVE).toBe("auto");
  });

  it("can be switched off with PAPR_DISABLE_PQ_TLS=1", () => {
    process.env.PAPR_DISABLE_PQ_TLS = "1";
    const mod = fakeTls(() => ({}));
    expect(enablePostQuantumTls(mod).enabled).toBe(false);
    expect(mod.DEFAULT_ECDH_CURVE).toBe("auto");
  });

  it("is applied on import in this runtime when supported", () => {
    let supported = true;
    try {
      tls.createSecureContext({ ecdhCurve: PREFERRED_TLS_GROUPS });
    } catch {
      supported = false;
    }
    if (supported) expect(tls.DEFAULT_ECDH_CURVE).toBe(PREFERRED_TLS_GROUPS);
  });

  it("Docker images use a Debian release whose OpenSSL supports ML-KEM (trixie+)", () => {
    const out = execFileSync("git", ["grep", "-h", "^FROM", "--", "Dockerfile.*"], {
      encoding: "utf8",
    });
    const froms = out.trim().split("\n");
    expect(froms.length).toBeGreaterThan(0);
    for (const line of froms) expect(line).not.toMatch(/bookworm|bullseye|buster/);
  });
});
