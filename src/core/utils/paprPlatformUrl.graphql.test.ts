import { afterEach, describe, expect, it, vi } from "vitest";
import { getConfiguredParseGraphqlUrl } from "./paprPlatformUrl.js";

describe("getConfiguredParseGraphqlUrl", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("PARSE_GRAPHQL_URL wins", () => {
    vi.stubEnv("PARSE_GRAPHQL_URL", "https://g.example/graphql/");
    vi.stubEnv("PARSE_SERVER_URL", "https://p.example/parse");
    expect(getConfiguredParseGraphqlUrl()).toBe("https://g.example/graphql");
  });
  it("follows PARSE_SERVER_URL so dev hosts don't hit production GraphQL", () => {
    vi.stubEnv("PARSE_GRAPHQL_URL", "");
    vi.stubEnv("PARSE_SERVER_URL", "https://parseserver-development.run.app/parse");
    expect(getConfiguredParseGraphqlUrl()).toBe("https://parseserver-development.run.app/graphql");
  });
  it("production by default", () => {
    vi.stubEnv("PARSE_GRAPHQL_URL", "");
    vi.stubEnv("PARSE_SERVER_URL", "");
    expect(getConfiguredParseGraphqlUrl()).toBe("https://server.papr.ai/graphql");
  });
});
