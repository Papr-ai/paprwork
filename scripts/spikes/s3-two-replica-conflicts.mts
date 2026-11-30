/**
 * Spike S3: two desktops (replicas A and B) sync one database. Reproduces the two ways
 * "every desktop counts its own IDs" breaks Turso sync, and checks whether the
 * `transform` hook gets a chance to fix the clashing change.
 *
 *   counting-id  : A and B each insert a new row with INTEGER PRIMARY KEY; both get id=N.
 *   unique-clash : A and B each insert a row that a UNIQUE index says can exist only once,
 *                  under different IDs (Release Desk's exceptions(pr_id,type) case).
 *
 * Needs a Turso database with the sync protocol (a throwaway dev DB: POST /api/cloud/databases/token on a
 * dev gateway with a new name). Run:
 *   S3_URL=libsql://... S3_TOKEN=... npx tsx scripts/spikes/s3-two-replica-conflicts.mts [--transform]
 */
import { connect } from "@tursodatabase/sync";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  buildConflictPlan, makeConflictTransform, readSchema, type ConflictPlan,
} from "../../src/gateway/services/tursoReplica/replicaUniqueConflictTransform.ts";

const URL = (process.env.S3_URL ?? "http://127.0.0.1:8089").replace(/^libsql:/, "https:");
const TOKEN = process.env.S3_TOKEN ?? "";
const auth: Record<string, string> = TOKEN ? { authorization: `Bearer ${TOKEN}` } : {};
const RUN = Date.now().toString(36);
const USE_TRANSFORM = process.argv.includes("--transform");
const seen: string[] = [];

async function cloud(sql: string): Promise<unknown[][]> {
  const res = await fetch(`${URL}/v2/pipeline`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: JSON.stringify({ requests: [{ type: "execute", stmt: { sql } }, { type: "close" }] }),
  });
  const r = ((await res.json()) as any).results[0];
  if (r.type !== "ok") throw new Error(`cloud: ${r.error?.message}`);
  return r.response.result.rows.map((row: any[]) => row.map((v) => v.value ?? null));
}

const plans = new Map<string, ConflictPlan>();
async function refreshPlan(name: string, db: any) {
  const all = async (sql: string) => (await (await db.prepare(sql)).all()) as any[];
  plans.set(name, buildConflictPlan(await readSchema(all)));
}

async function replica(name: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `s3-${name}-`));
  const fix = makeConflictTransform(() => plans.get(name) ?? new Map(), () => {});
  return connect({
    path: path.join(dir, "data.db"),
    url: URL,
    ...(TOKEN ? { authToken: TOKEN } : {}),
    clientName: `s3-${name}`,
    ...(USE_TRANSFORM
      ? {
          transform: (m: any) => {
            seen.push(`${name}:${m.changeType} ${m.tableName} id=${m.id}`);
            return process.argv.includes("--fix") ? fix(m) : null;
          },
        }
      : {}),
  } as any);
}

async function step(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    console.log(`  ok   ${label}`);
  } catch (e) {
    console.log(`  FAIL ${label}: ${(e as Error).message}`);
  }
}

async function main() {
  const t1 = `cnt_${RUN}`, t2 = `uq_${RUN}`;
  await cloud(`CREATE TABLE ${t1} (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT)`);
  await cloud(`INSERT INTO ${t1} (who) VALUES ('seed')`);
  await cloud(`CREATE TABLE ${t2} (id INTEGER PRIMARY KEY AUTOINCREMENT, pr TEXT, type TEXT, who TEXT)`);
  await cloud(`CREATE UNIQUE INDEX ${t2}_u ON ${t2}(pr, type)`);

  const t3 = `upd_${RUN}`;
  await cloud(`CREATE TABLE ${t3} (id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT, note TEXT)`);
  const a = await replica("A"), b = await replica("B");
  await a.pull(); await b.pull();
  await refreshPlan("A", a); await refreshPlan("B", b);

  console.log(`counting-id (${t1})`);
  await a.exec(`INSERT INTO ${t1} (who) VALUES ('A')`);
  await b.exec(`INSERT INTO ${t1} (who) VALUES ('B')`);
  await step("A push", () => a.push());
  await step("B pull", () => b.pull());
  await step("B push", () => b.push());
  await step("A pull", () => a.pull());
  console.log("  cloud:", JSON.stringify(await cloud(`SELECT id, who FROM ${t1} ORDER BY id`)));
  console.log("  A    :", JSON.stringify(await (await a.prepare(`SELECT id, who FROM ${t1} ORDER BY id`)).all()));
  console.log("  B    :", JSON.stringify(await (await b.prepare(`SELECT id, who FROM ${t1} ORDER BY id`)).all()));

  console.log(`unique-clash (${t2})`);
  // A's flag lands on id 3; B's copy of the same flag on id 1. Replaying B's id 1 over the cloud keeps
  // A's id 3 row, so (pr,type) now exists twice: the Release Desk failure.
  await a.exec(`INSERT INTO ${t2} (pr, type, who) VALUES ('a#1', 'other', 'A'), ('a#2', 'other', 'A'), ('m#1', 'unverified', 'A')`);
  await b.exec(`INSERT INTO ${t2} (pr, type, who) VALUES ('m#1', 'unverified', 'B')`);
  await step("A push", () => a.push());
  await step("B pull", () => b.pull());
  await step("B push", () => b.push());
  await step("B pull again", () => b.pull());
  console.log("  cloud:", JSON.stringify(await cloud(`SELECT id, pr, type, who FROM ${t2} ORDER BY id`)));
  console.log("  B    :", JSON.stringify(await (await b.prepare(`SELECT id, pr, type, who FROM ${t2} ORDER BY id`)).all()));
  console.log("  B pending ops:", JSON.stringify(await b.stats()));
  console.log(`insert-then-update (${t3})`);
  await a.exec(`INSERT INTO ${t3} (who, note) VALUES ('A', 'a-original')`);
  await b.exec(`INSERT INTO ${t3} (who, note) VALUES ('B', 'b-original')`);
  await b.exec(`UPDATE ${t3} SET note='b-edited' WHERE who='B'`);
  await step("A push", () => a.push());
  await step("B pull", () => b.pull());
  await step("B push", () => b.push());
  await step("A pull", () => a.pull());
  console.log("  cloud:", JSON.stringify(await cloud(`SELECT id, who, note FROM ${t3} ORDER BY id`)));
  console.log("  A    :", JSON.stringify(await (await a.prepare(`SELECT id, who, note FROM ${t3} ORDER BY id`)).all()));
  if (USE_TRANSFORM) console.log("transform saw:", seen.length ? seen.join(" | ") : "(nothing)");
  await a.close(); await b.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
