import { describe, expect, it } from "vitest";
import { isPlausibleCloudAppPath } from "./cloudAppHostContext.js";

describe("isPlausibleCloudAppPath", () => {
  it("accepts real app paths", () => {
    expect(isPlausibleCloudAppPath("85ZIB7mD1V", "scenario")).toBe(true);
    expect(isPlausibleCloudAppPath("85ZIB7mD1V", "linkedin-outreach-shawkat")).toBe(true);
    expect(isPlausibleCloudAppPath("ns-1", "app")).toBe(true);
  });

  it("rejects scanner paths that can never be an app", () => {
    expect(isPlausibleCloudAppPath("smtp", "phpinfo.php")).toBe(false);
    expect(isPlausibleCloudAppPath("vendor", "autoload.php")).toBe(false);
    expect(isPlausibleCloudAppPath("85ZIB7mD1V", ".env")).toBe(false);
    expect(isPlausibleCloudAppPath(".git", "config")).toBe(false);
    expect(isPlausibleCloudAppPath("~", ".aws")).toBe(false);
    expect(isPlausibleCloudAppPath("85ZIB7mD1V", "Scenario")).toBe(false);
  });

  it("still rejects reserved segments", () => {
    expect(isPlausibleCloudAppPath("api", "db")).toBe(false);
    expect(isPlausibleCloudAppPath("discover", "apps")).toBe(false);
  });
});
