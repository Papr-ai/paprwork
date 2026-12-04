import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/gateway/utils/cloudApiClient.js", () => ({ cloudApiFetch: vi.fn() }));
vi.mock("../../../src/gateway/services/CloudAppLineageService.js", () => ({ getCloudAppLineageService: () => ({ readLineageForApp: async () => null }) }));
vi.mock("../../../src/gateway/services/cloudPublishPrefs.js", () => ({ getAppPublishPrefs: () => ({}), setAppPublishPrefs: vi.fn() }));

import { audiencesPatchFromSharing, describeAudiences } from "../../../src/gateway/services/cloudAppAudiences.js";

const v9 = { accessModel: "audiences", audiences: { workspace: true, link: false, community: false }, workspaceRole: "viewer", linkRole: "none", communityRole: "none" } as const;

describe("audiencesPatchFromSharing", () => {
  it("adds the audiences marker on a legacy app", () => {
    expect(audiencesPatchFromSharing({ loginAccess: "team" }, null)).toMatchObject({ accessModel: "audiences", workspaceRole: "viewer", communityRole: "none" });
  });
  it("workspace + invite link (read_write) = Anyone with the link: Contributor, Community off", () => {
    expect(audiencesPatchFromSharing({ loginAccess: "team", externalLink: "read_write" }, { ...v9 })).toEqual({ workspaceRole: "viewer", linkRole: "contributor", communityRole: "none" });
  });
  it("public lists in Community and turns the link row off", () => {
    expect(audiencesPatchFromSharing({ loginAccess: "public", requireSignIn: false }, { ...v9 })).toEqual({ communityRole: "viewer", linkRole: "none", requireSignIn: false });
  });
  it("keeps an existing workspace role", () => {
    expect(audiencesPatchFromSharing({ loginAccess: "team" }, { ...v9, workspaceRole: "contributor" }).workspaceRole).toBe("contributor");
  });
  it("private closes workspace and Community", () => {
    expect(audiencesPatchFromSharing({ loginAccess: "private" }, { ...v9 })).toEqual({ workspaceRole: "none", communityRole: "none" });
  });
  it("describes only open audiences", () => {
    expect(describeAudiences({ ...v9, linkRole: "viewer" })).toEqual({ workspace: "viewer", link: "none", community: "none", requireSignIn: false });
  });
});

describe("audiencesAccessMode follows the link role, not the lagging linkPermission", () => {
  it("viewer link is link_read even when the server still says read_write", async () => {
    const { audiencesAccessMode } = await import("../../../src/gateway/services/cloudAppAudiences.js");
    const a = { accessModel: "audiences", visibility: "link_read_write", linkPermission: "read_write",
      audiences: { workspace: true, link: true, community: false }, workspaceRole: "viewer", linkRole: "viewer" } as const;
    expect(audiencesAccessMode(a as never)).toBe("link_read");
    expect(audiencesAccessMode({ ...a, linkRole: "contributor" } as never)).toBe("link_read_write");
    expect(audiencesAccessMode({ ...a, audiences: { workspace: true, link: false, community: false } } as never)).toBe("team");
  });
});

describe("code access follows the roles (papr-docs regression, Dec 3)", () => {
  it("Contributor anywhere turns it on; below that it's off", async () => {
    const { codeAccessFromRoles } = await import("../../../src/gateway/services/cloudAppAudiences.js");
    expect(codeAccessFromRoles({ ...v9, workspaceRole: "contributor" } as never)).toBe("install");
    expect(codeAccessFromRoles({ ...v9, communityRole: "contributor" } as never)).toBe("install");
    expect(codeAccessFromRoles({ ...v9, grants: [{ role: "maintainer" }] } as never)).toBe("install");
    expect(codeAccessFromRoles({ ...v9 } as never)).toBe("off");
    expect(codeAccessFromRoles({ ...v9, grants: [{ role: "viewer" }] } as never)).toBe("off");
  });
  it("syncAudiencePrefs saves it, so the next publish never sends a stale off", async () => {
    const prefs = await import("../../../src/gateway/services/cloudPublishPrefs.js");
    const { syncAudiencePrefs } = await import("../../../src/gateway/services/cloudAppAudiences.js");
    const set = prefs.setAppPublishPrefs as unknown as ReturnType<typeof vi.fn>;
    set.mockClear();
    syncAudiencePrefs("app-1", { ...v9, workspaceRole: "contributor", communityRole: "contributor" } as never);
    expect(set).toHaveBeenCalledWith("app-1", expect.objectContaining({ codeAccess: "install", audiencesModel: true }));
  });
});

describe("publish_cloud_app sets Share sheet roles directly", () => {
  it("explicit roles and people go straight into the patch", async () => {
    const { audiencesPatchFromArgs } = await import("../../../src/gateway/services/cloudAppAudiences.js");
    const people = [{ email: "elliott@papr.ai", role: "contributor" as const }];
    expect(audiencesPatchFromArgs({}, { workspaceRole: "contributor", people }, { ...v9 } as never)).toEqual({ workspaceRole: "contributor", grants: people });
  });
  it("adds the audiences marker on a legacy app", async () => {
    const { audiencesPatchFromArgs } = await import("../../../src/gateway/services/cloudAppAudiences.js");
    expect(audiencesPatchFromArgs({}, { communityRole: "contributor" }, null)).toEqual({ accessModel: "audiences", communityRole: "contributor" });
  });
  it("explicit roles win over the legacy mapping", async () => {
    const { audiencesPatchFromArgs } = await import("../../../src/gateway/services/cloudAppAudiences.js");
    expect(audiencesPatchFromArgs({ loginAccess: "team" }, { workspaceRole: "contributor" }, { ...v9 } as never)).toMatchObject({ workspaceRole: "contributor", communityRole: "none" });
  });
  it("roles alone are an access-only request (works from a team-data copy)", async () => {
    const { isAccessOnlyRequest } = await import("../../../src/core/utils/publishAccessOnly.js");
    expect(isAccessOnlyRequest({ workspaceRole: "contributor" })).toBe(true);
    expect(isAccessOnlyRequest({ people: [] })).toBe(true);
    expect(isAccessOnlyRequest({ workspaceRole: "contributor", codeAccess: "install" })).toBe(false);
  });
  it("describeAudiences returns the people list so agents can edit it", async () => {
    const { describeAudiences } = await import("../../../src/gateway/services/cloudAppAudiences.js");
    expect(describeAudiences({ ...v9, grants: [{ userId: "u1", role: "contributor" }] } as never)).toMatchObject({ people: [{ userId: "u1", role: "contributor" }] });
  });
});
