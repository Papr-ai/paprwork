/**
 * #1493 — main renews a subscription token the provider refused before its
 * expiry. The gateway reaches this over FORCE_OAUTH_REFRESH; before, the only
 * renewal path was expiry-driven, so a token revoked early (Claude Code renewed
 * the shared credential) stayed in the store until the next turn.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Token = { id: string; accessToken: string; refreshToken: string; expiresAt: string };
const state = vi.hoisted(() => ({
  token: undefined as undefined | { id: string; accessToken: string; refreshToken: string; expiresAt: string },
  cli: null as null | { accessToken: string; refreshToken?: string; expiresAt?: number },
  refreshCalls: [] as string[],
  refreshResult: (_rt: string): { accessToken: string; refreshToken: string; expiresIn: number } => ({
    accessToken: "sk-ant-oat01-renewed",
    refreshToken: "sk-ant-ort01-renewed",
    expiresIn: 3600,
  }),
}));

vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn() },
  shell: {},
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../../src/core/storage/OAuthTokenStorage.js", () => ({
  OAuthTokenStorage: class {
    async initialize() {}
    getTokenByProvider(p: string) { return p === "anthropic" ? state.token : undefined; }
    isTokenExpired(t: Token, bufferMinutes = 0) {
      return Date.parse(t.expiresAt) <= Date.now() + bufferMinutes * 60_000;
    }
    async updateToken(_id: string, f: { accessToken: string; refreshToken: string }) {
      state.token = { ...state.token!, accessToken: f.accessToken, refreshToken: f.refreshToken };
    }
  },
}));
vi.mock("../../src/core/services/ClaudeOAuthService.js", () => ({
  ClaudeOAuthService: class {
    async refreshToken(rt: string) {
      state.refreshCalls.push(rt);
      await new Promise((r) => setTimeout(r, 5));
      return state.refreshResult(rt);
    }
  },
}));
vi.mock("../../src/core/services/OpenAIOAuthService.js", () => ({ OpenAIOAuthService: class {} }));
vi.mock("../../src/core/services/ClaudeSetupTokenService.js", () => ({
  ClaudeSetupTokenService: class {
    setClaudeCliProvider() {}
    async readCredentialsFromCLIStorage() { return state.cli; }
  },
}));
vi.mock("../../src/electron/services/ClaudeCLIManager.js", () => ({
  getClaudeCLIManager: () => ({ setProgressCallback() {} }),
}));
vi.mock("../../src/electron/ipc/customKeys.js", () => ({ invalidateKeyCache: vi.fn() }));

const keys = {
  getKeyMetadataByName: async () => null,
  addKey: async () => undefined,
  updateKey: async () => undefined,
};

const oauth = await import("../../src/electron/ipc/oauth");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  state.token = {
    id: "t1",
    accessToken: "sk-ant-oat01-revoked",
    refreshToken: "sk-ant-ort01-ours",
    // Hours left: nothing expiry-driven would touch it.
    expiresAt: new Date(Date.now() + 6 * 3600_000).toISOString(),
  };
  state.cli = null;
  state.refreshCalls = [];
  await oauth.initializeOAuthIPC(keys as never);
});

describe("forceRefreshOAuthToken", () => {
  it("renews a refused token that has not expired", async () => {
    const result = await oauth.forceRefreshOAuthToken("anthropic", "sk-ant-oat01-revoked");
    expect(result).toEqual({ success: true, accessToken: "sk-ant-oat01-renewed" });
    expect(state.refreshCalls).toEqual(["sk-ant-ort01-ours"]);
  });

  it("adopts Claude Code's live token first, without rotating the grant again", async () => {
    state.cli = {
      accessToken: "sk-ant-oat01-from-claude-code",
      refreshToken: "sk-ant-ort01-cc",
      expiresAt: Date.now() + 8 * 3600_000,
    };
    const result = await oauth.forceRefreshOAuthToken("anthropic", "sk-ant-oat01-revoked");
    expect(result.accessToken).toBe("sk-ant-oat01-from-claude-code");
    expect(state.refreshCalls).toEqual([]);
  });

  it("does not adopt Claude Code's copy when it is the refused token", async () => {
    state.cli = {
      accessToken: "sk-ant-oat01-revoked",
      refreshToken: "sk-ant-ort01-ours",
      expiresAt: Date.now() + 6 * 3600_000,
    };
    const result = await oauth.forceRefreshOAuthToken("anthropic", "sk-ant-oat01-revoked");
    expect(result.accessToken).toBe("sk-ant-oat01-renewed");
    expect(state.refreshCalls).toHaveLength(1);
  });

  it("skips the network when the store already moved past the refused token", async () => {
    const result = await oauth.forceRefreshOAuthToken("anthropic", "sk-ant-oat01-older");
    expect(result).toEqual({ success: true, accessToken: "sk-ant-oat01-revoked" });
    expect(state.refreshCalls).toEqual([]);
  });

  it("runs one renewal for concurrent callers (loop + wrap-up hit the same 401)", async () => {
    const [a, b] = await Promise.all([
      oauth.forceRefreshOAuthToken("anthropic", "sk-ant-oat01-revoked"),
      oauth.forceRefreshOAuthToken("anthropic", "sk-ant-oat01-revoked"),
    ]);
    expect(a).toEqual(b);
    expect(state.refreshCalls).toHaveLength(1);
  });

  it("reports failure for a dead login instead of handing back the refused token", async () => {
    state.refreshResult = () => { throw new Error("invalid_grant"); };
    const result = await oauth.forceRefreshOAuthToken("anthropic", "sk-ant-oat01-revoked");
    expect(result.success).toBe(false);
    expect(result.accessToken).toBeUndefined();
  });
});
