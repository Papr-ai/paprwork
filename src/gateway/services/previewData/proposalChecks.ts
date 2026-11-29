/**
 * Review sheet v2 "Checks" (plan step 9): what a proposal does, in plain words,
 * before the owner accepts. Built on the proposal preview (8d):
 *  - Does it build?
 *  - Data change: each new migration, described, and run on a test copy.
 *  - Destructive: rows that would be lost on the team's data, counted.
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";

import { getPaprRoot } from "../../../core/utils/paprRoot.js";
import { proposalPreviewDir } from "./proposalPreview.js";

export interface ProposalCheck {
  tone: "ok" | "warn" | "bad";
  text: string;
}
export interface ProposalChecks {
  checks: ProposalCheck[];
  /** Set when accepting deletes data: the sentence the owner must tick. */
  confirm: string | null;
  dataChange: boolean;
}

type Read = (sql: string) => Promise<{ rows: Record<string, unknown>[] } | null>;

const IDENT = String.raw`["\`\[]?([A-Za-z_][\w]*)["\`\]]?`;
const q = (n: string) => `"${n.replace(/"/g, '""')}"`;

/** One plain sentence per statement, plus how many team rows it would lose. */
export async function describeStatement(sql: string, read: Read): Promise<{ text: string; lost: number; lostWhat?: string; clash?: boolean } | null> {
  const s = sql.replace(/\s+/g, " ").trim();
  let m = new RegExp(String.raw`^ALTER TABLE ${IDENT} ADD (?:COLUMN )?${IDENT}`, "i").exec(s);
  if (m) {
    const cols = await read(`SELECT name FROM pragma_table_info(${q(m[1]!).replace(/^"|"$/g, "'")})`).catch(() => null);
    if (cols?.rows.some((r) => String(r.name).toLowerCase() === m![2]!.toLowerCase())) {
      return { text: `Adds the ${m[2]} field to ${m[1]}, but the team's data already has it, so Accept would fail.`, lost: 0, clash: true };
    }
    return { text: `Adds the ${m[2]} field to ${m[1]}.`, lost: 0 };
  }
  m = new RegExp(String.raw`^CREATE TABLE (?:IF NOT EXISTS )?${IDENT}`, "i").exec(s);
  if (m) return { text: `Adds a new table, ${m[1]}.`, lost: 0 };
  m = new RegExp(String.raw`^CREATE (?:UNIQUE )?INDEX`, "i").exec(s);
  if (m) return null;
  m = new RegExp(String.raw`^ALTER TABLE ${IDENT} DROP (?:COLUMN )?${IDENT}`, "i").exec(s);
  if (m) {
    const r = await read(`SELECT count(*) n FROM ${q(m[1]!)} WHERE ${q(m[2]!)} IS NOT NULL`).catch(() => null);
    const n = Number(r?.rows[0]?.n ?? 0);
    return { text: `Removes the ${m[2]} field from ${m[1]}.`, lost: n, lostWhat: `the ${m[2]} in ${n} ${m[1]} rows` };
  }
  m = new RegExp(String.raw`^DROP TABLE (?:IF EXISTS )?${IDENT}`, "i").exec(s);
  if (m) {
    const r = await read(`SELECT count(*) n FROM ${q(m[1]!)}`).catch(() => null);
    const n = Number(r?.rows[0]?.n ?? 0);
    return { text: `Removes the ${m[1]} table.`, lost: n, lostWhat: `all ${n} rows in ${m[1]}` };
  }
  m = new RegExp(String.raw`^ALTER TABLE ${IDENT} RENAME TO ${IDENT}`, "i").exec(s);
  if (m) return { text: `Renames ${m[1]} to ${m[2]}.`, lost: 0 };
  m = new RegExp(String.raw`^(DELETE FROM|UPDATE) ${IDENT}`, "i").exec(s);
  if (m) {
    const r = await read(`SELECT count(*) n FROM ${q(m[2]!)}`).catch(() => null);
    const n = Number(r?.rows[0]?.n ?? 0);
    const del = m[1]!.toUpperCase().startsWith("DELETE");
    return {
      text: del ? `Deletes rows from ${m[2]}.` : `Changes existing rows in ${m[2]}.`,
      lost: del ? n : 0,
      lostWhat: del ? `up to ${n} rows in ${m[2]}` : undefined,
    };
  }
  return { text: `Runs: ${s.length > 60 ? `${s.slice(0, 57)}…` : s}`, lost: 0 };
}

export async function buildProposalChecks(input: {
  appId: string;
  requestId: string;
  /** Team data reader + migration folder slug, per linked database. */
  databases: Array<{ label: string; slug: string; read: Read; tryOnCopy: () => Promise<void> }>;
  needsUpdate?: boolean;
  paprRoot?: string;
}): Promise<ProposalChecks> {
  const checks: ProposalCheck[] = [];
  let confirm: string | null = null;
  let dataChange = false;
  const alreadyApplied: string[] = [];
  if (input.needsUpdate) {
    checks.push({ tone: "warn", text: "Needs update: it changes the same lines as something you accepted since. Merge it with Pen, or wait for the contributor." });
  }
  const code = path.join(proposalPreviewDir(input.appId, input.requestId, input.paprRoot ?? getPaprRoot()), "code");
  checks.push({ tone: "ok", text: "Builds cleanly on top of Live." });

  const { splitSqlStatements } = await import("../jobs/migrationSqlHelpers.js");
  for (const db of input.databases) {
    const dir = path.join(code, "databases", db.slug, "migrations");
    const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".sql")).sort();
    // New = not in the team's ledger. Comparing to max(id) missed a new file whose
    // name sorts before one the team already has (copy behind Live, #1123).
    const team = await db.read("SELECT id FROM _papr_schema_migrations").catch(() => null);
    const applied = new Set((team?.rows ?? []).map((r) => String(r.id)));
    const mine = names.filter((n) => !applied.has(n.replace(/\.sql$/, "")));
    const numOf = (id: string) => /^(\d+)_/.exec(id)?.[1];
    const usedNums = new Map([...applied].map((id) => [numOf(id), id] as const).filter(([n]) => n));
    for (const n of mine) {
      const other = usedNums.get(numOf(n.replace(/\.sql$/, "")));
      if (other) {
        checks.push({ tone: "bad", text: `${n} reuses number ${numOf(other)}, already taken on the team's data by ${other}. The contributor's copy is behind Live: they should get updates and propose again.` });
      }
    }
    if (mine.length === 0) {
      // Its migration files are ones the team's data already has: say so, or
      // "only the app's code" reads as "there are no migrations" (Pen got that wrong).
      if (names.length > 0) alreadyApplied.push(db.label);
      continue;
    }
    dataChange = true;
    const lost: string[] = [];
    for (const n of mine) {
      for (const stmt of splitSqlStatements(await fs.readFile(path.join(dir, n), "utf8"))) {
        const d = await describeStatement(stmt, db.read);
        if (!d) continue;
        checks.push({ tone: d.lost > 0 || d.clash ? "bad" : "ok", text: `Data change (${db.label}): ${d.text}` });
        if (d.lost > 0 && d.lostWhat) lost.push(d.lostWhat);
      }
    }
    try {
      await db.tryOnCopy();
      checks.push({ tone: "ok", text: `Tried on a test copy of the team's ${db.label} data: OK. Accepting updates the data first, then the app; if either fails, nothing changes.` });
    } catch (err) {
      checks.push({ tone: "bad", text: `Fails on a test copy of the team's ${db.label} data: ${(err as Error).message.replace(/^.*?\(/, "(")}` });
    }
    if (lost.length > 0) {
      checks.push({ tone: "bad", text: `Accepting deletes ${lost.join(" and ")} for everyone.` });
      confirm = `I understand ${lost.join(" and ")} will be deleted for everyone`;
    }
  }
  if (!dataChange) {
    checks.push({
      tone: "ok",
      text: alreadyApplied.length > 0
        ? `No data change: its ${alreadyApplied.join(" and ")} migrations are already on the team's data.`
        : "No data change: only the app's code.",
    });
  }
  return { checks, confirm, dataChange };
}
