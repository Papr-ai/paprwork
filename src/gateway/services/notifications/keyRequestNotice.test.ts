import { describe, it, expect } from "vitest";
import { keyServiceName, keyRequestTitle, keyRequestBody } from "./noticeSources.js";

describe("key request notice wording", () => {
  it("names the service, not the env var", () => {
    expect(keyServiceName("QDRANT_CLOUD_MANAGEMENT_KEY")).toBe("Qdrant Cloud");
    expect(keyServiceName("NEO4J_AURA_CLIENT_SECRET")).toBe("Neo4j Aura");
    expect(keyServiceName("GITHUB_TOKEN")).toBe("Github");
    expect(keyRequestTitle("QDRANT_CLOUD_MANAGEMENT_KEY")).toBe("Pen is waiting for your Qdrant Cloud key");
  });
  it("falls back to the raw name when there is no service word", () => {
    expect(keyServiceName("API_KEY")).toBe("API_KEY");
    expect(keyRequestTitle("API_KEY")).toBe("Pen is waiting for a key (API_KEY)");
  });
  it("keeps the reason and the exact key name in the body", () => {
    expect(keyRequestBody("QDRANT_CLOUD_MANAGEMENT_KEY", "Check backups for SOC 2.")).toBe("Check backups for SOC 2.\nKey name: QDRANT_CLOUD_MANAGEMENT_KEY");
    expect(keyRequestBody("X_TOKEN")).toContain("Key name: X_TOKEN");
  });
});
