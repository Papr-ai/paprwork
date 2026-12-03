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

describe("job permission key wording", () => {
  it("names services for one or two keys, counts for more", async () => {
    const { keyListPhrase } = await import("./noticeSources.js");
    expect(keyListPhrase(["QDRANT_API_KEY"])).toBe("your Qdrant key");
    expect(keyListPhrase(["NEO4J_AURA_CLIENT_ID", "NEO4J_AURA_CLIENT_SECRET"])).toBe("your Neo4j Aura keys");
    expect(keyListPhrase(["OPENAI_API_KEY", "GITHUB_TOKEN"])).toBe("your Openai and Github keys");
    expect(keyListPhrase(["A_KEY", "B_KEY", "C_KEY"])).toBe("3 keys");
    expect(keyListPhrase(["API_KEY"])).toBe("a key (API_KEY)");
  });
});
