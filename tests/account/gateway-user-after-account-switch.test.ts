import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Signing in as another account rewrites settings.json but not the gateway's
// spawn env. Cloud calls must follow settings.json, or they go out as the old
// account and the server answers 403 "not a workspace member".
let root: string;
vi.mock("../../src/core/utils/paprRoot.js", () => ({
  getPaprDataDir: () => path.join(root, "data"),
}));
vi.mock("../../src/core/utils/appWorkspaceScope.js", () => ({
  readActiveAppWorkspaceScope: () => ({ organizationId: "o", namespaceId: "n" }),
}));

const writeProfile = (paprUserId: string) => {
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "settings.json"), JSON.stringify({ profile: { paprUserId } }));
};

describe("gateway Papr user after an account switch", () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "papr-user-"));
    vi.stubEnv("PAPRWORK_TELEMETRY_PAPR_USER_ID", "oldUser01");
    vi.stubEnv("GATEWAY_MODE", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("uses the signed-in profile, not the user the gateway started with", async () => {
    const m = await import("../../src/gateway/utils/paprUserId.js");
    writeProfile("newUser02");
    m.invalidatePaprUserIdCache();
    expect(m.getPaprUserId()).toBe("newUser02");
  });

  it("falls back to the spawn env during boot, before settings.json has the profile", async () => {
    const m = await import("../../src/gateway/utils/paprUserId.js");
    m.invalidatePaprUserIdCache();
    expect(m.resolvePaprUserIdentity()).toEqual({ userId: "oldUser01", state: "known" });
  });

  it("cloud agent runs keep the per-run acting user", async () => {
    vi.stubEnv("GATEWAY_MODE", "cloud_agent");
    const m = await import("../../src/gateway/utils/paprUserId.js");
    writeProfile("ownerUser");
    m.invalidatePaprUserIdCache();
    expect(m.getPaprUserId()).toBe("oldUser01");
  });
});

describe("gateway Papr workspace after an account switch", () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "papr-ws-"));
    vi.stubEnv("PAPR_WORKSPACE_ID", "oldWs0001");
    vi.stubEnv("GATEWAY_MODE", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("uses the signed-in profile's workspace, falling back to the spawn env", async () => {
    const m = await import("../../src/gateway/utils/paprGatewayProfile.js");
    m.invalidateGatewayPaprProfileCache();
    expect(m.getPaprWorkspaceId()).toBe("oldWs0001");
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    fs.writeFileSync(path.join(root, "data", "settings.json"), JSON.stringify({ profile: { paprWorkspaceId: "newWs0002" } }));
    m.invalidateGatewayPaprProfileCache();
    expect(m.getPaprWorkspaceId()).toBe("newWs0002");
  });
});
