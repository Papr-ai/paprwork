import { describe, expect, it } from "vitest";
import { keyShareTarget, planKeyShares } from "../utils/shareOwnerKeysModel";
import type { CustomKey } from "../types/settings";

const key = (name: string, extra: Partial<CustomKey> = {}): CustomKey => ({
  id: `k-${name}`, name, permission: "always", createdAt: "", updatedAt: "", ...extra,
});

describe("keyShareTarget: who can install the app", () => {
  it("Contributor+ people count; Viewers and the publisher don't", () => {
    const t = keyShareTarget({
      workspaceRole: "none",
      publisherUserId: "Amir",
      grants: [
        { userId: "shawkat", role: "contributor" },
        { userId: "viewer1", role: "viewer" },
        { userId: "amir", role: "admin" },
        { email: "Dona@papr.ai", role: "maintainer" },
        { email: "stranger@x.com", role: "admin" },
      ],
      members: [{ userId: "DONA", email: "dona@papr.ai" }, { userId: "shawkat" }, { userId: "viewer1" }],
    });
    expect(t).toEqual({ team: false, userIds: ["dona", "shawkat"] });
  });

  it("people outside the workspace never get keys", () => {
    const t = keyShareTarget({
      workspaceRole: "none", publisherUserId: "amir",
      grants: [{ userId: "outsider", role: "admin" }, { userId: "shawkat", role: "contributor" }],
      members: [{ userId: "shawkat" }],
    });
    expect(t.userIds).toEqual(["shawkat"]);
  });

  it("workspace Contributor shares with the team; workspace Viewer doesn't", () => {
    expect(keyShareTarget({ workspaceRole: "contributor", grants: [], publisherUserId: "a" }).team).toBe(true);
    expect(keyShareTarget({ workspaceRole: "viewer", grants: [], publisherUserId: "a" }).team).toBe(false);
  });
});

describe("planKeyShares: widen Who can use it, never narrow", () => {
  const owner = ["SECUREFRAME_ACCESSKEY", "ATLAS_PRIVATE_KEY", "MISSING_KEY"];

  it("team target moves private and member keys to the team; team/org keys stay", () => {
    const keys = [
      key("SECUREFRAME_ACCESSKEY"),
      key("ATLAS_PRIVATE_KEY", { vaultAudience: "members", vaultAudienceMemberIds: ["x"] }),
      key("OTHER", {}),
    ];
    const plans = planKeyShares({ ownerKeyNames: owner, keys, target: { team: true, userIds: [] } });
    expect(plans.map((p) => [p.name, p.previousAudience, p.nextAudience])).toEqual([
      ["SECUREFRAME_ACCESSKEY", "user", "namespace"],
      ["ATLAS_PRIVATE_KEY", "members", "namespace"],
    ]);
    const already = planKeyShares({
      ownerKeyNames: owner,
      keys: [key("SECUREFRAME_ACCESSKEY", { vaultAudience: "org" }), key("ATLAS_PRIVATE_KEY", { vaultAudience: "namespace" })],
      target: { team: true, userIds: [] },
    });
    expect(already).toEqual([]);
  });

  it("people target adds only the missing people to the member list", () => {
    const keys = [key("SECUREFRAME_ACCESSKEY", { vaultAudience: "members", vaultAudienceMemberIds: ["Shawkat"] }), key("ATLAS_PRIVATE_KEY")];
    const plans = planKeyShares({ ownerKeyNames: owner, keys, target: { team: false, userIds: ["dona", "shawkat"] } });
    expect(plans.map((p) => [p.name, p.nextAudience, p.memberIds])).toEqual([
      ["SECUREFRAME_ACCESSKEY", "members", ["Shawkat", "dona"]],
      ["ATLAS_PRIVATE_KEY", "members", ["dona", "shawkat"]],
    ]);
    const done = planKeyShares({
      ownerKeyNames: ["ATLAS_PRIVATE_KEY"],
      keys: [key("ATLAS_PRIVATE_KEY", { vaultAudience: "members", vaultAudienceMemberIds: ["dona"] })],
      target: { team: false, userIds: ["dona"] },
    });
    expect(done).toEqual([]);
  });

  it("skips teammates' shared keys, refused names and OAuth sign-ins", () => {
    const keys = [
      key("SECUREFRAME_ACCESSKEY", { vaultOrigin: "shared" }),
      key("ATLAS_PRIVATE_KEY", { vaultShareBlocked: true }),
      key("OPENAI_API_KEY", { managedBy: "oauth" }),
    ];
    const plans = planKeyShares({ ownerKeyNames: [...owner, "OPENAI_API_KEY"], keys, target: { team: true, userIds: [] } });
    expect(plans).toEqual([]);
  });

  it("nobody can install: nothing to do", () => {
    expect(planKeyShares({ ownerKeyNames: owner, keys: [key("ATLAS_PRIVATE_KEY")], target: { team: false, userIds: [] } })).toEqual([]);
  });
});
