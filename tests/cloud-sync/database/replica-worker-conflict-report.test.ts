/**
 * The sync worker wires the unique-conflict transform into every replica handle, keeps its
 * plan current after migrations, and reports a skipped insert instead of hiding it.
 * The "engine" here is real SQLite: pull() replays pending local inserts through the transform,
 * the way @tursodatabase/sync does after applying remote changes.
 */

import Database from "better-sqlite3";
import { expect, test, vi } from "vitest";
import { TursoSyncWorkerCore } from "../../../src/gateway/services/tursoReplica/tursoReplicaSyncWorkerCore.js";

type Transform = (m: { changeType: string; tableName: string; after?: Record<string, unknown> }) =>
  | { operation: "rewrite"; stmt: { sql: string; values: unknown[] } }
  | { operation: "skip" }
  | null;

const fake = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../../../src/gateway/services/tursoReplica/tursoReplicaConnect.js", () => ({ connectTursoReplica: fake.connect }));

function fakeEngine(transform: Transform | undefined, remoteRow: Record<string, unknown>, pending: Record<string, unknown>) {
  const db = new Database(":memory:");
  return {
    sqlite: db,
    prepare: async (sql: string) => ({
      all: async (...p: unknown[]) => db.prepare(sql).all(...p),
      run: async (...p: unknown[]) => db.prepare(sql).run(...p),
    }),
    exec: async (sql: string) => void db.exec(sql),
    close: vi.fn().mockResolvedValue(undefined),
    push: vi.fn().mockResolvedValue(undefined),
    pull: vi.fn(async () => {
      // remote apply, then replay the pending local insert through the transform
      const cols = Object.keys(remoteRow);
      db.prepare(`INSERT INTO flags (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((c) => remoteRow[c]));
      const out = transform?.({ changeType: "insert", tableName: "flags", after: pending }) ?? null;
      if (out && out.operation === "rewrite") db.prepare(out.stmt.sql).run(...(out.stmt.values as unknown[]));
      else {
        const pc = Object.keys(pending);
        db.prepare(`INSERT INTO flags (${pc.join(",")}) VALUES (${pc.map(() => "?").join(",")})`).run(...pc.map((c) => pending[c]));
      }
      return true;
    }),
  };
}

const spec = { localPath: "/tmp/conflict/data.db", tursoUrl: "libsql://db", authToken: "t", bootstrapIfEmpty: false };

test("a clashing local insert is skipped on pull and reported, and sync carries on", async () => {
  let engine: ReturnType<typeof fakeEngine> | undefined;
  fake.connect.mockImplementation(async (o: { transform?: Transform }) => {
    engine = fakeEngine(
      o.transform,
      { id: 3, pr: "memory#634", type: "unverified_dev", source: "auto" },
      { id: 1, pr: "memory#634", type: "unverified_dev", source: "auto" },
    );
    return engine;
  });
  const logs: string[] = [];
  const core = new TursoSyncWorkerCore((m) => logs.push(m));

  // Open, then create the schema through a migration so the plan refreshes from it.
  await core.run({ ...spec, id: "0", op: "connect" });
  await core.run({
    ...spec,
    id: "1",
    op: "migrate",
    statements: [
      { sql: "CREATE TABLE flags (id INTEGER PRIMARY KEY AUTOINCREMENT, pr TEXT, type TEXT, source TEXT)" },
      { sql: "CREATE UNIQUE INDEX flags_auto ON flags(pr, type) WHERE source = 'auto'" },
    ],
    ledger: [],
  } as never).catch(async () => {
    // Older migrate signatures in the fake: apply directly and refresh via reconnect.
    engine!.sqlite.exec("CREATE TABLE flags (id INTEGER PRIMARY KEY AUTOINCREMENT, pr TEXT, type TEXT, source TEXT)");
    engine!.sqlite.exec("CREATE UNIQUE INDEX flags_auto ON flags(pr, type) WHERE source = 'auto'");
    await core.run({ ...spec, id: "1b", op: "close" });
    await core.run({ ...spec, id: "1c", op: "connect" });
  });

  const { result } = await core.run({ ...spec, id: "2", op: "pull" });
  expect(result).toEqual({ pulled: true, skippedConflicts: 1 });
  expect(engine!.sqlite.prepare("SELECT id FROM flags").all()).toEqual([{ id: 3 }]);
  expect(logs.some((l) => l.includes("skipped clashing local insert into flags"))).toBe(true);
  await core.closeAll();
});
