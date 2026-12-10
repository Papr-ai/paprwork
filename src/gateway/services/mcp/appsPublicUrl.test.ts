import { describe, expect, it } from "vitest";
import { appPublicUrl, appsPublicUrl } from "./config.js";
import { buildPageUrl } from "./buildTools.js";

describe("connector links follow the environment's app host", () => {
  it("prod: explicit public URL wins", () => {
    expect(appsPublicUrl({ PAPR_CLOUD_APP_PUBLIC_URL: "https://apps.papr.ai/", PAPR_MCP_RESOURCE_URL: "https://mcp.papr.ai/mcp" })).toBe("https://apps.papr.ai");
    expect(appsPublicUrl({ PAPR_CLOUD_APPS_PUBLIC_URL: "https://x.example", PAPR_CLOUD_APP_PUBLIC_URL: "https://apps.papr.ai" })).toBe("https://x.example");
  });
  it("dev: the host that serves /mcp also serves the apps", () => {
    expect(appsPublicUrl({ PAPR_MCP_RESOURCE_URL: "https://papr-cloud-app-host-dev-x.a.run.app/mcp" })).toBe("https://papr-cloud-app-host-dev-x.a.run.app");
  });
  it("mcp.papr.ai alone is not an apps host; default is apps.papr.ai", () => {
    expect(appsPublicUrl({ PAPR_MCP_RESOURCE_URL: "https://mcp.papr.ai/mcp" })).toBe("https://apps.papr.ai");
    expect(appsPublicUrl({})).toBe("https://apps.papr.ai");
  });
  it("app links, with the per-app domain hook", () => {
    expect(appPublicUrl("https://dev.example/", "ns", "crm")).toBe("https://dev.example/ns/crm");
    expect(appPublicUrl("https://apps.papr.ai", "ns", "crm", "https://crm.acme.com/")).toBe("https://crm.acme.com");
  });
  it("build page link uses the given base", () => {
    expect(buildPageUrl("r1", "https://dev.example/build/")).toBe("https://dev.example/build/r1");
  });
});
