import { beforeEach, describe, expect, it, vi } from "vitest";

const getPaprUserId = vi.fn<() => string | undefined>();
const getApiKey = vi.fn<(name: string) => Promise<string | undefined>>();
vi.mock("./paprUserId.js", () => ({ getPaprUserId: () => getPaprUserId() }));
vi.mock("./keyResolver.js", () => ({ getApiKey: (n: string) => getApiKey(n) }));

const { cloudActingUserProofHeaders } = await import("./cloudActingUser.js");

describe("cloudActingUserProofHeaders", () => {
  beforeEach(() => {
    getPaprUserId.mockReset();
    getApiKey.mockReset();
  });

  it("sends the signed-in user's Parse session as proof", async () => {
    getPaprUserId.mockReturnValue("user-1");
    getApiKey.mockResolvedValue("r:session ");
    expect(await cloudActingUserProofHeaders()).toEqual({ "X-Session-Token": "r:session" });
    expect(getApiKey).toHaveBeenCalledWith("PAPR_SESSION_TOKEN");
  });

  it("sends nothing when there is no acting user", async () => {
    getPaprUserId.mockReturnValue(undefined);
    expect(await cloudActingUserProofHeaders()).toEqual({});
    expect(getApiKey).not.toHaveBeenCalled();
  });

  it("sends nothing when no session is stored or the keychain fails", async () => {
    getPaprUserId.mockReturnValue("user-1");
    getApiKey.mockResolvedValue(undefined);
    expect(await cloudActingUserProofHeaders()).toEqual({});
    getApiKey.mockRejectedValue(new Error("locked"));
    expect(await cloudActingUserProofHeaders()).toEqual({});
  });
});
