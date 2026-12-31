import { describe, expect, it } from "vitest";
import { devOutputCap } from "./devOutputCap.js";

describe("devOutputCap", () => {
  it("applies on the dev cloud gateway", () => {
    expect(devOutputCap({ K_SERVICE: "papr-cloud-agent-gateway-dev", PAPR_DEV_MAX_OUTPUT_TOKENS: "3000" })).toBe(3000);
  });

  it("is ignored in production and on desktop", () => {
    expect(devOutputCap({ K_SERVICE: "papr-cloud-agent-gateway", PAPR_DEV_MAX_OUTPUT_TOKENS: "3000" })).toBeUndefined();
    expect(devOutputCap({ PAPR_DEV_MAX_OUTPUT_TOKENS: "3000" })).toBeUndefined();
  });

  it("ignores bad values and never goes below 1024", () => {
    const dev = { K_SERVICE: "papr-cloud-agent-gateway-dev" };
    expect(devOutputCap(dev)).toBeUndefined();
    expect(devOutputCap({ ...dev, PAPR_DEV_MAX_OUTPUT_TOKENS: "abc" })).toBeUndefined();
    expect(devOutputCap({ ...dev, PAPR_DEV_MAX_OUTPUT_TOKENS: "10" })).toBe(1024);
  });
});
