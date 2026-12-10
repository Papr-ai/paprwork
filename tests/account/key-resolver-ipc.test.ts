import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  clearKeyCache,
  getApiKeys,
  getAuthEpoch,
  getPaprApiKey,
  getProviderAuth,
  preserveEnvKeyBeforeOverwrite,
} from "../../src/gateway/utils/keyResolver.js";
import type {
  RequestKeysMessage,
  KeysResponseMessage,
} from "../../src/core/types/gateway-ipc.js";
import { EventEmitter } from "events";

class FakeIpcProcess extends EventEmitter {
  public sentMessages: RequestKeysMessage[] = [];

  send = (message: unknown): void => {
    const typedMessage = message as RequestKeysMessage;
    this.sentMessages.push(typedMessage);
    const response: KeysResponseMessage = {
      type: "KEYS_RESPONSE",
      requestId: typedMessage.requestId,
      keys: {
        OPENAI_API_KEY: "ipc-key",
      },
    };
    this.emit("message", response);
  };
}

describe("keyResolver IPC flow", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalPaprOrg = process.env.PAPR_ORG_ID;
  const originalPaprNamespace = process.env.PAPR_NAMESPACE_ID;

  const originalAnthropicKey = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    clearKeyCache();
    delete process.env.OPENAI_API_KEY;
    delete process.env.PAPR_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalPaprOrg === undefined) delete process.env.PAPR_ORG_ID;
    else process.env.PAPR_ORG_ID = originalPaprOrg;
    if (originalPaprNamespace === undefined) delete process.env.PAPR_NAMESPACE_ID;
    else process.env.PAPR_NAMESPACE_ID = originalPaprNamespace;
    if (originalAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalAnthropicKey;
  });

  test("uses process.env in development mode", async () => {
    process.env.NODE_ENV = "development";
    process.env.OPENAI_API_KEY = "env-dev-key";

    const keys = await getApiKeys(["OPENAI_API_KEY"]);

    expect(keys.OPENAI_API_KEY).toBe("env-dev-key");
  });

  test("a Papr key left in a provider slot by a proxy session is not resolved as that provider's key", async () => {
    // A Papr-proxy session used to write the Papr key into OPENAI_API_KEY; the
    // next job then sent it to api.openai.com and got 401 "Incorrect API key".
    process.env.NODE_ENV = "development";
    process.env.OPENAI_API_KEY = "sk-org-ABC-namespace-DEF-secret";
    process.env.ANTHROPIC_API_KEY = "sk-org-ABC-namespace-DEF-secret";

    const keys = await getApiKeys(["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]);

    expect(keys.OPENAI_API_KEY).toBeUndefined();
    expect(keys.ANTHROPIC_API_KEY).toBeUndefined();
  });

  test("a ChatGPT sign-in token left in OPENAI_API_KEY is not resolved as a Platform key", async () => {
    // A ChatGPT sign-in session writes its access token (a JWT) into
    // OPENAI_API_KEY; a later job read it as a Platform key and got a 401.
    process.env.NODE_ENV = "development";
    process.env.OPENAI_API_KEY = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig";

    const keys = await getApiKeys(["OPENAI_API_KEY"]);

    expect(keys.OPENAI_API_KEY).toBeUndefined();
  });

  test("Settings key wins over .env when IPC is available, even in development", async () => {
    // npm start sets NODE_ENV=development. The previous shortcut returned
    // process.env and never asked main for the key the user pasted in Settings.
    process.env.NODE_ENV = "development";
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-stale-from-dotenv";

    class SettingsIpc extends EventEmitter {
      send = (message: unknown): void => {
        const typedMessage = message as RequestKeysMessage;
        this.emit("message", {
          type: "KEYS_RESPONSE",
          requestId: typedMessage.requestId,
          keys: { ANTHROPIC_API_KEY: "sk-ant-api03-from-settings" },
        } satisfies KeysResponseMessage);
      };
    }

    const keys = await getApiKeys(["ANTHROPIC_API_KEY"], new SettingsIpc());

    expect(keys.ANTHROPIC_API_KEY).toBe("sk-ant-api03-from-settings");
  });

  test("ignores an OAuth token sitting in a provider's API key env var", async () => {
    // The pi-ai OAuth path assigns the OAuth token to ANTHROPIC_API_KEY, and an
    // OAuth token is never a valid Platform key.
    process.env.NODE_ENV = "development";
    process.env.ANTHROPIC_API_KEY = "sk-ant-oat01-not-a-platform-key";

    const keys = await getApiKeys(["ANTHROPIC_API_KEY"]);

    expect(keys.ANTHROPIC_API_KEY).toBeUndefined();
  });

  test("recovers the real API key after the OAuth path overwrites env", async () => {
    process.env.NODE_ENV = "development";
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-real-platform-key";

    preserveEnvKeyBeforeOverwrite("ANTHROPIC_API_KEY");
    process.env.ANTHROPIC_API_KEY = "sk-ant-oat01-oauth-token";

    const keys = await getApiKeys(["ANTHROPIC_API_KEY"]);

    expect(keys.ANTHROPIC_API_KEY).toBe("sk-ant-api03-real-platform-key");
  });

  test("requests keys via IPC in production and caches response", async () => {
    process.env.NODE_ENV = "production";
    const fakeIpc = new FakeIpcProcess();
    const first = await getApiKeys(["OPENAI_API_KEY"], fakeIpc);
    const second = await getApiKeys(["OPENAI_API_KEY"], fakeIpc);

    expect(first.OPENAI_API_KEY).toBe("ipc-key");
    expect(second.OPENAI_API_KEY).toBe("ipc-key");
    expect(fakeIpc.sentMessages).toHaveLength(1);
  });

  test("falls back to env vars if IPC is unavailable in production", async () => {
    process.env.NODE_ENV = "production";
    process.env.OPENAI_API_KEY = "env-fallback-key";
    const fakeIpcWithoutSend = {
      on: (_event: "message", _listener: (message: unknown) => void): void => {},
      off: (_event: "message", _listener: (message: unknown) => void): void => {},
    };
    const keys = await getApiKeys(["OPENAI_API_KEY"], fakeIpcWithoutSend);

    expect(keys.OPENAI_API_KEY).toBe("env-fallback-key");
  });

  test("bumps the auth epoch when cached credentials are cleared", () => {
    // Chat sessions keep the credential they resolved at creation, so the epoch is
    // the only signal telling them an auth-mode switch invalidated it.
    const before = getAuthEpoch();

    clearKeyCache("ANTHROPIC_API_KEY");

    expect(getAuthEpoch()).toBeGreaterThan(before);
  });

  test("re-asks main for OAuth tokens even when one is already cached", async () => {
    // Main withholds the OAuth token once the user picks API key, so a cached
    // token must not stop us from re-reading that decision.
    process.env.NODE_ENV = "development";
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-real-platform-key";

    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    let withholdOAuth = false;

    class TogglingOAuthIpc extends EventEmitter {
      public sentMessages: RequestKeysMessage[] = [];

      send = (message: unknown): void => {
        const typedMessage = message as RequestKeysMessage;
        this.sentMessages.push(typedMessage);
        this.emit("message", {
          type: "KEYS_RESPONSE",
          requestId: typedMessage.requestId,
          keys: {},
          oauthTokens: withholdOAuth
            ? {}
            : { anthropic: { accessToken: "sk-ant-oat01-token", expiresAt } },
        } satisfies KeysResponseMessage);
      };
    }

    const fakeIpc = new TogglingOAuthIpc();

    const asOAuth = await getProviderAuth("anthropic", fakeIpc);
    expect(asOAuth).toEqual({ type: "oauth", token: "sk-ant-oat01-token" });

    withholdOAuth = true;
    clearKeyCache();
    const asApiKey = await getProviderAuth("anthropic", fakeIpc);

    expect(asApiKey).toEqual({
      type: "apiKey",
      key: "sk-ant-api03-real-platform-key",
    });
    expect(fakeIpc.sentMessages).toHaveLength(2);
  });

  test("getProviderAuth coalesces OAuth IPC refresh within TTL", async () => {
    process.env.NODE_ENV = "development";
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-real-platform-key";

    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const fakeIpc = new FakeIpcProcess();
    fakeIpc.send = (message: unknown): void => {
      const typedMessage = message as RequestKeysMessage;
      fakeIpc.sentMessages.push(typedMessage);
      fakeIpc.emit("message", {
        type: "KEYS_RESPONSE",
        requestId: typedMessage.requestId,
        keys: {},
        oauthTokens: {
          anthropic: { accessToken: "sk-ant-oat01-token", expiresAt },
        },
      } satisfies KeysResponseMessage);
    };

    await getProviderAuth("anthropic", fakeIpc);
    await getProviderAuth("anthropic", fakeIpc);

    expect(fakeIpc.sentMessages).toHaveLength(1);
  });

  test("getPaprApiKey rejects IPC key scoped to a different namespace", async () => {
    process.env.NODE_ENV = "production";
    process.env.PAPR_ORG_ID = "Y8D4H7Yp3Z";
    process.env.PAPR_NAMESPACE_ID = "85ZIB7mD1V";

    class WrongNamespaceIpc extends EventEmitter {
      public sentMessages: RequestKeysMessage[] = [];

      send = (message: unknown): void => {
        const typedMessage = message as RequestKeysMessage;
        this.sentMessages.push(typedMessage);
        this.emit("message", {
          type: "KEYS_RESPONSE",
          requestId: typedMessage.requestId,
          keys: {
            PAPR_API_KEY:
              "sk-org-T1HzjVDD3R-namespace-aXNvpekYXn-stale-secret",
          },
        } satisfies KeysResponseMessage);
      };
    }

    const fakeIpc = new WrongNamespaceIpc();
    const key = await getPaprApiKey(fakeIpc);

    expect(key).toBeUndefined();
    expect(fakeIpc.sentMessages).toHaveLength(1);
  });
});

import { forceOAuthRefreshViaIPC } from "../../src/gateway/utils/keyResolver.js";

describe("forceOAuthRefreshViaIPC (#1493)", () => {
  class RenewingIpc extends EventEmitter {
    public sent: Array<Record<string, unknown>> = [];
    constructor(private readonly reply: { success: boolean; accessToken?: string }) {
      super();
    }
    send = (message: unknown): void => {
      const m = message as Record<string, unknown>;
      this.sent.push(m);
      queueMicrotask(() =>
        this.emit("message", {
          type: "FORCE_OAUTH_REFRESH_RESPONSE",
          requestId: m.requestId,
          response: this.reply,
        }),
      );
    };
  }

  test("asks main to renew the refused token and returns the new one", async () => {
    const ipc = new RenewingIpc({ success: true, accessToken: "sk-ant-oat01-renewed" });
    const token = await forceOAuthRefreshViaIPC("anthropic", "sk-ant-oat01-revoked", ipc);
    expect(token).toBe("sk-ant-oat01-renewed");
    expect(ipc.sent[0]).toMatchObject({
      type: "FORCE_OAUTH_REFRESH",
      provider: "anthropic",
      rejectedToken: "sk-ant-oat01-revoked",
    });
    expect(ipc.listenerCount("message")).toBe(0);
  });

  test("returns null when main could not renew it", async () => {
    const ipc = new RenewingIpc({ success: false });
    expect(await forceOAuthRefreshViaIPC("anthropic", "x", ipc)).toBeNull();
  });
});
