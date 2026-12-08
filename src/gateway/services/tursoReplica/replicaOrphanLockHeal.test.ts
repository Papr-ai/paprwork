import { describe, expect, it } from "vitest";
import { clearOrphanLockHolder, lockedPathFromError, type OrphanLockDeps } from "./replicaOrphanLockHeal.js";

const FILE = "/u/Papr/data/databases/ops-monitor/data.db-changes";
const WORKER = "/Applications/Papr Work.app/Contents/MacOS/Papr Work /x/app.asar/dist/gateway/services/tursoReplica/tursoReplicaSyncWorkerEntry.js";
const GATEWAY = "/Applications/Papr Work.app/Contents/MacOS/Papr Work /x/app.asar/dist/gateway/index.js";

/** procs: pid -> [ppid, command]; holders: pids lsof reports for FILE. */
function deps(holders: number[], procs: Record<number, [number, string]>, selfPid = 500): OrphanLockDeps & { killed: number[] } {
  const killed: number[] = [];
  return {
    platform: "darwin",
    selfPid,
    killed,
    kill: (pid) => killed.push(pid),
    log: () => {},
    run: async (cmd, args) => {
      if (cmd === "lsof") return args.includes(FILE) ? holders.join("\n") + "\n" : "";
      const p = procs[Number(args[args.length - 1])];
      return p ? `${p[0]} ${p[1]}\n` : "";
    },
  };
}

describe("lockedPathFromError", () => {
  it("reads the path out of the engine's lock error", () => {
    expect(lockedPathFromError(new Error(`database error: Locking error: Failed locking file '${FILE}'. File is locked by another process`))).toBe(FILE);
    expect(lockedPathFromError(new Error("database is locked"))).toBeNull();
  });
});

describe("clearOrphanLockHolder", () => {
  it("kills a sync worker reparented to launchd (the field case)", async () => {
    const d = deps([34432], { 34432: [1, WORKER] });
    expect(await clearOrphanLockHolder(FILE, d)).toEqual([34432]);
  });

  it("kills a worker reparented to a subreaper that is not a gateway", async () => {
    const d = deps([700], { 700: [42, WORKER], 42: [1, "/lib/systemd/systemd --user"] });
    expect(await clearOrphanLockHolder(FILE, d)).toEqual([700]);
  });

  it("never touches a worker another live Papr instance owns", async () => {
    const d = deps([800], { 800: [900, WORKER], 900: [1, GATEWAY] });
    expect(await clearOrphanLockHolder(FILE, d)).toEqual([]);
  });

  it("never touches our own worker or ourselves", async () => {
    const d = deps([500, 501], { 501: [500, WORKER] });
    expect(await clearOrphanLockHolder(FILE, d)).toEqual([]);
  });

  it("never touches a non-worker holder (sqlite3 shell, backup tool)", async () => {
    const d = deps([600], { 600: [1, "/usr/bin/sqlite3 data.db"] });
    expect(await clearOrphanLockHolder(FILE, d)).toEqual([]);
  });

  it("does nothing on Windows", async () => {
    const d = { ...deps([34432], { 34432: [1, WORKER] }), platform: "win32" as const };
    expect(await clearOrphanLockHolder(FILE, d)).toEqual([]);
  });
});
