import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../paprUserId.js", () => ({ getPaprUserId: vi.fn() }));

import { getPaprUserId } from "../paprUserId.js";
import { paprProxyHeaders } from "../paprProxyProvider.js";

describe("paprProxyHeaders", () => {
  afterEach(() => vi.mocked(getPaprUserId).mockReset());

  it("names the signed-in user so the proxy charges them, not the key owner", () => {
    vi.mocked(getPaprUserId).mockReturnValue("WkPutXGdqg");
    expect(paprProxyHeaders("sk-org-x")).toEqual({
      "X-API-Key": "sk-org-x",
      "X-Papr-User-Id": "WkPutXGdqg",
    });
  });

  it("sends only the key when nobody is signed in (open-source install)", () => {
    vi.mocked(getPaprUserId).mockReturnValue(undefined);
    expect(paprProxyHeaders("sk-org-x")).toEqual({ "X-API-Key": "sk-org-x" });
  });
});
