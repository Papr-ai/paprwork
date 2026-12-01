import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/gatewayHttpBase", () => ({ getGatewayHttpBase: () => "http://gw" }));
const { checkVaultName, nameNotice, suggestFreeName } = await import("../utils/vaultNameCheck");

const names: Record<string, string> = { amir: "Amir Kabbara" };
const ownerName = (id?: string) => (id && names[id]) || "a teammate";

afterEach(() => vi.unstubAllGlobals());

describe("nameNotice: what the key sheet shows under the name", () => {
  it("free, mine or unknown (offline): nothing", () => {
    for (const check of [null, { name: "K", status: "free" as const }, { name: "K", status: "mine" as const }]) {
      expect(nameNotice({ check, ownerName, myKeyNames: [] })).toEqual({ kind: "none" });
    }
  });

  it("taken and shared with me: use theirs (opens their key)", () => {
    const n = nameNotice({
      check: { name: "AMPLITUDE_API_KEY", status: "taken", ownerUserId: "amir", youHaveAccess: true },
      ownerName, sharedWithMeKeyId: "k-amir", myKeyNames: [],
    });
    expect(n).toEqual({ kind: "use-theirs", owner: "Amir Kabbara", keyId: "k-amir" });
  });

  it("taken, not shared with me: ask the owner or rename to a free name", () => {
    const n = nameNotice({
      check: { name: "AMPLITUDE_API_KEY", status: "taken", ownerUserId: "amir", youHaveAccess: false },
      ownerName, myKeyNames: ["AMPLITUDE_API_KEY_2"],
    });
    expect(n).toEqual({ kind: "ask-or-rename", owner: "Amir Kabbara", ownerUserId: "amir", suggestion: "AMPLITUDE_API_KEY_3" });
  });
});

describe("nameNotice: your own key", () => {
  it("a name you already use wins over any cloud answer (saving would overwrite it)", () => {
    for (const check of [null, { name: "K", status: "mine" as const }, { name: "K", status: "taken" as const, ownerUserId: "amir", youHaveAccess: false }]) {
      expect(nameNotice({ check, ownerName, myKeyNames: ["K"], myKeyIdWithName: "k1" })).toEqual({ kind: "yours", keyId: "k1" });
    }
  });
});

describe("suggestFreeName", () => {
  it("adds _2, skips names you already use, and replaces an existing suffix", () => {
    expect(suggestFreeName("KEY", [])).toBe("KEY_2");
    expect(suggestFreeName("KEY", ["key_2", "KEY_3"])).toBe("KEY_4");
    expect(suggestFreeName("KEY_2", ["KEY_2"])).toBe("KEY_3");
  });
});

describe("checkVaultName", () => {
  it("asks the gateway's cloud proxy with the upper-cased name and org", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: "taken", ownerUserId: "amir", youHaveAccess: false })));
    vi.stubGlobal("fetch", fetchMock);
    const r = await checkVaultName("amplitude_api_key", "org-1");
    expect(fetchMock.mock.calls[0][0]).toBe("http://gw/api/cloud/vault/name-check?name=AMPLITUDE_API_KEY&target_org_id=org-1");
    expect(r).toEqual({ name: "AMPLITUDE_API_KEY", status: "taken", ownerUserId: "amir", shareScope: undefined, youHaveAccess: false });
  });

  it("returns null when the server can't answer (old server, offline, signed out)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    expect(await checkVaultName("K")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await checkVaultName("K")).toBeNull();
  });
});
