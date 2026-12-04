import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  creditsAfterRefusedSignIn,
  drainCloudRunSignInExpired,
  markCloudRunSignInExpired,
} from "./cloudRunAuthExpiry.js";

const saved = { ...process.env };
const signIn = { apiKey: "sk-ant-oat01-x", authType: "oauth" as const };
const refused = 'API error (401): {"type":"authentication_error","message":"OAuth token has expired"}';

describe("cloud run with a refused Claude/ChatGPT sign-in", () => {
  beforeEach(() => {
    process.env.GATEWAY_MODE = "cloud_agent";
    drainCloudRunSignInExpired();
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("finishes on Papr credits through the proxy", () => {
    expect(
      creditsAfterRefusedSignIn({ auth: signIn, errorText: refused, producedOutput: false, paprApiKey: "papr_k" }),
    ).toEqual({ apiKey: "papr_k", authType: "apiKey", usePaprProxy: true });
  });

  it("leaves everything else alone", () => {
    const base = { auth: signIn, errorText: refused, producedOutput: false, paprApiKey: "papr_k" };
    expect(creditsAfterRefusedSignIn({ ...base, producedOutput: true })).toBeNull();
    expect(creditsAfterRefusedSignIn({ ...base, paprApiKey: undefined })).toBeNull();
    expect(creditsAfterRefusedSignIn({ ...base, errorText: "429 rate limit exceeded" })).toBeNull();
    expect(creditsAfterRefusedSignIn({ ...base, auth: { apiKey: "sk-x", authType: "apiKey" } })).toBeNull();
    expect(
      creditsAfterRefusedSignIn({ ...base, auth: { ...signIn, usePaprProxy: true } }),
    ).toBeNull();
    process.env.GATEWAY_MODE = "desktop";
    expect(creditsAfterRefusedSignIn(base)).toBeNull();
  });

  it("reports the provider once (ChatGPT as openai)", () => {
    markCloudRunSignInExpired("openai-codex");
    expect(drainCloudRunSignInExpired()).toBe("openai");
    expect(drainCloudRunSignInExpired()).toBeNull();
  });
});
