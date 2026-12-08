/**
 * Post-quantum TLS for every outbound Node connection (fetch/undici, https, tls, libsql).
 *
 * Offers the hybrid X25519MLKEM768 key exchange first, so traffic recorded today
 * can't be decrypted later by a quantum computer ("harvest now, decrypt later").
 * Classical groups stay in the list, so servers without PQ support still connect.
 *
 * Why this is needed: the desktop gateway runs on Electron's Node, which uses BoringSSL.
 * Its default group list ("auto") does NOT include ML-KEM. Node builds on OpenSSL 3.5+
 * already offer it by default; setting it explicitly there is harmless.
 *
 * Imported for side effects as the FIRST import of each gateway entry point.
 */
import tls from "node:tls";

export const POST_QUANTUM_GROUP = "X25519MLKEM768";
export const PREFERRED_TLS_GROUPS = `${POST_QUANTUM_GROUP}:X25519:P-256:P-384`;

export type PostQuantumTlsResult =
  | { enabled: true; groups: string }
  | { enabled: false; reason: string };

/** Set tls.DEFAULT_ECDH_CURVE to prefer ML-KEM when the TLS library supports it. */
export function enablePostQuantumTls(
  tlsModule: Pick<typeof tls, "createSecureContext"> & { DEFAULT_ECDH_CURVE: string } = tls,
): PostQuantumTlsResult {
  if (process.env.PAPR_DISABLE_PQ_TLS === "1") {
    return { enabled: false, reason: "disabled by PAPR_DISABLE_PQ_TLS" };
  }
  try {
    // Throws on TLS libraries that don't know the group (e.g. OpenSSL < 3.5).
    // Probing first means we never break outbound connections.
    tlsModule.createSecureContext({ ecdhCurve: PREFERRED_TLS_GROUPS });
  } catch (error) {
    return {
      enabled: false,
      reason: `TLS library lacks ${POST_QUANTUM_GROUP}: ${(error as Error).message}`,
    };
  }
  tlsModule.DEFAULT_ECDH_CURVE = PREFERRED_TLS_GROUPS;
  return { enabled: true, groups: PREFERRED_TLS_GROUPS };
}

const result = enablePostQuantumTls();
if (!result.enabled && process.env.PAPR_DISABLE_PQ_TLS !== "1") {
  console.warn(`[tls] Post-quantum key exchange not enabled: ${result.reason}`);
}
