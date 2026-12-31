import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudVaultKeyEntry } from "../../core/utils/cloudReposScope.js";

vi.mock("../../core/utils/cloudReposScope.js", () => ({
  buildCloudVaultRequestBody: (keys: CloudVaultKeyEntry[], scope: string) => ({ scope, keys }),
}));

const { fanOutPersonalKeysToWorkspaces, listLocalWorkspaceOrgIds, listMemberWorkspaceOrgIds, selectFanOutEntries } =
  await import("./vaultWorkspaceFanOut.js");

const claude: CloudVaultKeyEntry = { name: "ANTHROPIC_API_KEY", value: "tok-1", shareScope: "user" };

function okFetch() {
  return vi.fn(async (_url: string, init: { body: string }) => {
    void init;
    return new Response(JSON.stringify({ synced: 1, created: [], updated: [], deleted: [] }), { status: 200 });
  });
}

describe("vaultWorkspaceFanOut", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fanout-"));
    process.env.PAPR_VAULT_FANOUT_STATE_PATH = path.join(dir, "state.json");
  });

  it("lists real org folders, not _shared/_local", () => {
    for (const d of ["orgA", "orgB", "_shared", "_local"]) fs.mkdirSync(path.join(dir, "orgs", d), { recursive: true });
    expect(listLocalWorkspaceOrgIds(dir)).toEqual(["orgA", "orgB"]);
  });

  it("targets only local orgs the signed-in user is a member of", () => {
    const cachePath = path.join(dir, "cache.json");
    fs.writeFileSync(cachePath, JSON.stringify({
      userId: "me", workspaces: [{ organizationId: "gz" }, { organizationId: "papr" }, { organizationId: "remoteOnly" }],
    }));
    const localOrgIds = ["gz", "papr", "otherAccount", "leftOrg"];
    expect(listMemberWorkspaceOrgIds({ userId: "me", cachePath, localOrgIds })).toEqual(["gz", "papr"]);
    expect(listMemberWorkspaceOrgIds({ userId: "someoneElse", cachePath, localOrgIds })).toEqual([]);
    expect(listMemberWorkspaceOrgIds({ userId: undefined, cachePath, localOrgIds })).toEqual([]);
    expect(listMemberWorkspaceOrgIds({ userId: "me", cachePath: path.join(dir, "missing.json"), localOrgIds })).toEqual([]);
  });

  it("only fans out personal all-workspace keys", () => {
    const entries: CloudVaultKeyEntry[] = [
      claude,
      { name: "TEAM_KEY", value: "x", shareScope: "org" },
      { name: "ORG_ONLY", value: "y", shareScope: "user", targetOrgId: "orgA" },
      { name: "LOCAL_ONLY", value: "z", shareScope: "user" },
    ];
    const names = new Set(["ANTHROPIC_API_KEY", "TEAM_KEY", "ORG_ONLY"]);
    expect(selectFanOutEntries(entries, names).map((e) => e.name)).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("pushes to every other workspace with targetOrgId, then skips until the value changes", async () => {
    const fetchImpl = okFetch();
    const run = (entries: CloudVaultKeyEntry[]) =>
      fanOutPersonalKeysToWorkspaces({
        gatewayPort: 1, entries, activeOrgId: "active", orgIds: ["active", "gz", "rr"],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

    const first = await run([claude]);
    expect(first.pushed).toEqual(["gz", "rr"]);
    const bodies = fetchImpl.mock.calls.map((c) => JSON.parse(c[1].body).keys[0].targetOrgId);
    expect(bodies).toEqual(["gz", "rr"]);

    const second = await run([claude]);
    expect(second.skipped).toEqual(["gz", "rr"]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const third = await run([{ ...claude, value: "tok-2" }]);
    expect(third.pushed).toEqual(["gz", "rr"]);
  });

  it("records a refusing workspace and retries it next time", async () => {
    const fetchImpl = vi.fn(async (_u: string, init: { body: string }) =>
      JSON.parse(init.body).keys[0].targetOrgId === "gz"
        ? new Response("No active subscription", { status: 402 })
        : new Response(JSON.stringify({}), { status: 200 }),
    );
    const opts = {
      gatewayPort: 1, entries: [claude], activeOrgId: "active", orgIds: ["gz", "rr"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    };
    const first = await fanOutPersonalKeysToWorkspaces(opts);
    expect(first.failures.map((f) => [f.organizationId, f.status])).toEqual([["gz", 402]]);
    const second = await fanOutPersonalKeysToWorkspaces(opts);
    expect(second.skipped).toEqual(["rr"]);
    expect(second.failures).toHaveLength(1);
  });
});
