> **Paths:** `$PAPR_HOME` = active org/namespace workspace (`~/Papr/orgs/{orgId}/namespaces/{nsId}/`). See `docs/PAPR_WORKSPACE_PATHS.md`. Prefer app/job tools over raw paths.

# App & Jobs Guide (V2)

Complete guide for building mini-apps, jobs, and app+job pipelines in Paprwork V2.

## The Golden Rule

> **Mock the UI first, show the user, get approval, THEN build the backend.**
> **Test each piece independently before connecting them.**

## Default Stage Flow

1. **Prototype UI** — Build a thin mockup with placeholder data (`create_app`). Make sure you use the Liquid Glass Design System skill when designing the app. Align on outcomes and states.
2. **Validate upstream data** — Run small API/data probes with `bash` before committing schema. Inspect actual field names, pagination, auth constraints.
3. **Define contracts** — Lock SQLite write model (what jobs produce) and read model (what the app queries). Add indexes for app query paths.
4. **Implement jobs** — Create with `create_job`, execute with `run_job`, inspect with `read_job_logs`. Adjust schema based on observed outputs.
5. **Wire app to data** — `create_database` → `attach_database` → mini-app calls `/api/db/query` and `/api/db/write` with `sourceId`. Jobs use `writeDbIds` to populate DBs. Validate end-to-end with realistic records across all UX states.
6. **Write the App Card** — `apps/{appId}/docs/APP_CARD.md` with the five fixed sections, then index each section into memory. See `APP_CARD_GUIDE.md`. This is what makes the app's storage, schema, and footguns findable later; source code alone does not answer those questions.

If the task is tiny and explicit, merge steps. Always explain tradeoffs when skipping discovery. **Step 6 is not optional for apps that will be used again** — and it is the step to repeat whenever you modify an existing app.

---

## Bash tool vs create_job (agent work)

**Do not create python/bash jobs for quick one-offs.** The bash tool is the right default for exploration and single-run tasks.

| Use `bash` tool | Use `create_job` |
|-----------------|------------------|
| One-time API probe (`curl`, test auth, inspect response) | Mini-app button triggers it (`/api/jobs/run`) |
| Peek at sqlite / file structure before designing schema | Scheduled (cron / interval) |
| Install a package, git op, quick transform (<60s) | User will rerun by name ("run the sync job") |
| "Try this now" during the current chat | Writes to registry DBs via `writeDbIds` for a linked app |
| | Multi-step pipeline with `dependsOn` |
| | Needs run history, retries, or delivery |

**Examples:**
```javascript
// ✅ One-time Reddit API check — bash, NOT a job
bash({ command: "curl -s -H 'Authorization: Bearer ${REDDIT_TOKEN}' 'https://oauth.reddit.com/api/v1/me'" })

// ✅ Daily sync the app depends on — job
create_job({ name: "Reddit Sync", type: "python", appIds: [appId], command: "python3 code/sync.py", schedule: { enabled: true, intervalMs: 3600000 } })
```

**Common mistake:** Creating `type: "python"` jobs for a single curl or sqlite query you'll never run again. Use bash first; promote to a job only when reuse, scheduling, or app wiring justifies it.

---

## Database linking

**Not every mini-app needs a database.** Content-only apps (no `/api/db/*`) skip linking entirely.

### Standard flow (create → attach → query/write)

Like any app with a database: create the DB, attach it, name it in every SQL call.

```javascript
// 1. Create registry DB
const { dbId } = await create_database({ name: "Billing" })

// 2. Attach to mini-app (many DBs per app; same DB on many apps)
await attach_database({ appId, dbId, alias: "billing" })

// 3. Mini-app — read
await fetch('/api/db/query', {
  method: 'POST',
  body: JSON.stringify({
    appId,
    sourceId: 'billing',  // alias — required when 2+ linked DBs
    sql: 'SELECT * FROM invoices WHERE status = ?',
    params: ['open'],
  }),
})

// 4. Mini-app — write (all linked DBs are writable)
await fetch('/api/db/write', {
  method: 'POST',
  body: JSON.stringify({
    appId,
    sourceId: 'billing',
    sql: 'INSERT INTO invoices (amount) VALUES (?)',
    params: [100],
  }),
})

// 5. Optional — job that syncs/fills the DB
create_job({
  name: "Sync billing",
  appIds: [appId],
  writeDbIds: [dbId],
  type: "python",
  command: 'python3 sync.py --db "$PAPR_DB_BILLING"',
})
```

- **`sourceId`** = alias from `attach_database` — name which DB on every `/api/db/*` call
- **Single linked DB:** `sourceId` may be omitted
- **Multiple linked DBs:** `sourceId` required (400 if missing)
- **No primary/default DB** — explicit naming only
- **`$JOB_DB`** — job scratch only; never auto-linked to apps

### Manual link (job-owned or re-link)

```javascript
link_app_data_source({ appId, dbId, alias: "billing" })   // registry DB
link_app_data_source({ appId, jobId, alias: "sync" })     // promote job data.db to registry
```

Prefer `attach_database` for registry DBs. Use `link_app_data_source` when attaching a job's existing SQLite file.

### Typical mini-app + job build flow

```javascript
create_app({ title: "Dashboard", ... })
const { dbId } = await create_database({ name: "Dashboard data" })
await attach_database({ appId, dbId, alias: "main" })
create_job({
  name: "Sync",
  appIds: [appId],
  writeDbIds: [dbId],
  type: "python",
  command: 'python3 code/main.py --db "$PAPR_DB_MAIN"',
})
// App reads/writes via /api/db/* with sourceId: 'main'
```

For **per-user isolation**: `create_database({ isolation: "per-user" })` + `attach_database`.

### Schema migrations (registry DBs)

Registry DBs sync to Turso. Schema changes **must** use migration files — bash blocks raw `ALTER TABLE` on synced paths.

**Create migrations with `papr_db_create_migration({ dbId, name, sql })`.** The system names the file `NNNN_YYYYMMDDHHMMSS_name.sql` (next number + UTC timestamp) and applies it, so collaborators can't collide on a filename. Don't hand-write migration files or pick numbers; never rename existing ones. **Never hard-code a user id in migration or seed SQL** — write `'{{papr.owner_user_id}}'`; it's filled with the database owner at apply time (publisher on a team shared DB, the installer on a fork or copy). Your own literal id is converted automatically by `papr_db_create_migration`. (The `write_file` example below shows the resulting layout.)

```javascript
write_file({
  path: "$PAPR_HOME/data/databases/billing/migrations/0001_init.sql",
  content: `
CREATE TABLE invoices (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(12)))),
  amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
);`.trim(),
})
// Apply: run_job({ writeDbIds: [dbId] }) or app Publish changes / sync
```

**Required:** Every synced table needs a **PRIMARY KEY** (`TEXT PRIMARY KEY` or a composite PK). Without it, delta sync and row versioning are disabled.

**Synced IDs must be the same on every device, never counted locally.** Each desktop (and each job run on a different desktop) syncs its own copy, so a counting id (`INTEGER PRIMARY KEY` / `AUTOINCREMENT`) hands out the same number twice: one row silently overwrites the other. Pick one:
- **Natural key** when the row has one: `id = 'paprwork#1178'`, or `'paprwork#1178:unverified_dev'` for "one flag per PR and type". Every device writes the same row, so copies merge. Write with `INSERT ... ON CONFLICT(id) DO UPDATE` or `INSERT OR IGNORE`.
- **Random id** for everything else (log entries, sign-offs, notes): `id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(12))))`, or `crypto.randomUUID()` / `uuid.uuid4().hex` in code.
- **Don't** add a separate `UNIQUE` rule to say "one per X" — make X the id instead. Two devices adding the same X under different ids can't be merged (sync sets the later one aside).
- Sort by `created_at`, not by id.

**Plan A (Turso Sync replica — rolling out):** When cloud sync is on, registry DB rows/schema authority moves to **Turso primary** via `@tursodatabase/sync` (`push()` / `pull()`). Agents apply migrations immediately — git Upload ships migration **files** for collaboration only; it does **not** execute schema on Turso.

| Task | Tool / API |
|------|------------|
| New schema change | `papr_db_create_migration({ dbId, name, sql })` — names + applies |
| Re-apply existing `migrations/*.sql` | `papr_db_apply_migration({ dbId, migrationId })` — Turso primary when online |
| Row DML | `papr_db_exec({ dbId, sql })` or mini-app `/api/db/write` — **no DDL** under Plan A |
| Sync status / recovery | `papr_db_sync_status`, `repair_cloud_sync` |
| Local rows, empty Turso (copy/migration) | Restore backup if needed → strip sidecars → `papr_db_apply_migration_cloud` + `papr_db_push` — **not** `bootstrap_remote` |
| Push / pull (recovery only) | `papr_db_push` / `papr_db_pull` — hidden from main agent when Plan A is on |
| Code + publish | `push_cloud_sync({ appId })` or Publish / Publish changes in the app tab — git + replica push |

DML auto-pushes when online. After offline row work, use **Publish changes** or `repair_cloud_sync({ strategy: 'pull' })` before editing again. Job scratch DBs (`$JOB_DB`) stay legacy until cutover.

**Breaking schema changes (drop, rename, table rebuild) publish together with the app code.** By default (unless `PAPR_BREAKING_MIGRATION_HOLD=0`), `papr_db_create_migration` with a breaking change applies it locally and **holds** that database: sync for it pauses in both directions, local reads/writes keep working (they're journaled), and the next publish of the app migrates the cloud, verifies the structure, replays the held writes and switches the live app to the new code at the same moment. So:
- Ship the code that uses the new structure in the **same turn** as the migration; the publish at end of turn carries both.
- `get_cloud_sync_status` shows `heldForPublish` on that database — this is expected. **Don't** `papr_db_push`, `repair_cloud_sync`, or reseed it; just publish the app.
- Prefer additive changes (new column/table + backfill) when the old live app must keep working before the publish.
- If publish reports a structure mismatch, the hold stays and the old code stays live — read the error, fix the migration, publish again.
- While a database is held, that app's code edits stay local too (background uploads skip it). Publishing sends the database change first, then the code — so a held app never serves new code against an old schema.

**Platform-managed (auto-added, do not create):** `_papr_created_at`, `_papr_updated_at`, `_papr_row_version` — used for conflict resolution across devices.

### Live vs Preview (share bar)

- **Live** = the team's version. **Preview** = your changes (or one proposal a reviewer is trying). The focus block's **View:** line says which is open.
- Code edits always go to Preview (the app folder); Live changes only on publish or an accepted proposal.
- A pending data change (teammate on shared data; owner of a live app) is tried on a **test copy**: `papr_db_create_migration` returns `testedOnly: true`, Preview shows it, the real database gets it on accept/publish (database first, then code).
- `papr_db_query` / `papr_db_exec` need `target: "preview" | "live"` while a test copy exists. Teammate Live writes need `confirmedWithUser: true` after asking.
- Jobs run from Preview (or with `PAPR_DATA_TARGET=preview`) use the test copy; schedules and Live use real data.
- `data/live-code/`, `data/preview-data/`, `data/proposal-preview/` are local caches — not synced, never edit.

### Cloud Turso naming (paprwork-v2 ↔ memory server)

| Linked source | Turso short name | With `isolation: "per-user"` |
|---------------|------------------|--------------------------------|
| Job `$PAPR_HOME/Jobs/{jobId}/data/data.db` | `j-{jobId8}` | `j-{jobId8}-u-{userId8}` |
| Registry `$PAPR_HOME/data/databases/.../data.db` | `d-{dbId8}` | `d-{dbId8}-u-{userId8}` |

- `data-sources.json` is the contract — cloud app host and cloud agent runs only see linked sources.
- `attach_database` / `link_app_data_source` writes `data-sources.json`; Turso sync follows on cloud sync.
- Cloud agent prepare (`memory` server) returns `tursoSources[]` for each linked source; gateway bookends pull/push by `syncKey` (jobId or dbId).

### Multi-user data models (do not confuse with publish settings)

| Model | When to use | Agent action |
|-------|-------------|--------------|
| **Publish access only** | Control who can open `apps.papr.ai` URL | Cloud publish prefs (`loginAccess`, `externalLink`) — no DB change |
| **Shared DB + `user_id` column** | Simple filtering; all users share one Turso DB | Add `user_id` to schema; app queries `WHERE user_id = ?` |
| **Per-user DB isolation** | Strong separation; no cross-user reads | `create_database({ isolation: "per-user" })` — platform creates `-u-{userId8}` Turso DB per user |

Publish access and per-user DB isolation are **independent**. A team-visible app can still use per-user databases.

---

## V2 Tools Reference

| Tool | Purpose |
|------|---------|
| `list_apps` | List all existing mini-apps (ALWAYS call this first!) |
| `create_app` | Create a mini-app with HTML/CSS/JS files |
| `read_app_file` | Read app file content with line numbers |
| `edit_file` | Patch any file by path (mini-apps, jobs, repos — routes automatically) |
| `edit_app_file_lines` | Mini-app line-range edits (multi-line HTML/JS blocks) |
| `list_app_files` | List all files in an app |
| `list_jobs` | List all jobs with status, deps, dir path (call before create!) |
| `get_cloud_sync_status` | **Cloud debug** — GitHub/Turso sync (incl. replica pendingPush/migrationConflict), publish, jobs, heartbeat |
| `push_cloud_sync` | Force git + Turso push (replica-aware); row-only fixes → `papr_db_push` |
| `query_cloud_turso` | Read-only SQL on Turso cloud replica |
| `inspect_cloud_repo` | Read/list files in cloud GitHub repo |
| `create_job` | Create a job with retries, dependencies, delivery |
| `update_job` | Patch job config (command, requirements, schedule, deps) |
| `delete_job` | Remove a job from the index (optionally wipe files) |
| `run_job` | Execute a job and inspect output |
| `read_job_logs` | Read job execution logs |
| `list_job_files` / `read_job_file` / `edit_file` | Browse and patch job scripts (use `$PAPR_HOME/Jobs/{jobId}/…` path) |
| `link_app_data_source` | Wire app to job's SQLite database **or** registry `dbId` |
| `create_database` | Create standalone DB in registry (no job required) |
| `attach_database` | Link registry `dbId` to mini-app with optional `alias` |
| `delete_database` | Tombstone registry DB (safe when apps still linked) |
| `read_app_data_sources` | List linked data sources for an app |
| `export_app_bundle` | Package app + jobs + schemas as portable app bundle |
| `import_app_bundle` | Install app bundle from local path or GitHub URL |
| `list_community_apps` | Browse forkable Papr Cloud apps (Community / Team Apps tabs) |
| `install_cloud_app` | Fork or track a published cloud app into the workspace |
| `list_app_bundles` | List **local** bundles in `$PAPR_HOME/bundles/` (from `export_app_bundle`, not Community discovery) |
| `get_app_bundle_info` | Preview app bundle contents without importing |

**Mini-App REST APIs** (called with `fetch()` from within the app — no auth, same-origin):

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/api/db/schema?appId=ID` | GET | List linked SQLite tables & columns |
| `/api/access?appId=ID` | GET | **Caller identity** — `{ mode, isOwner, canRead, canWrite, loggedIn, userId?, email?, appId }` — server-resolved when signed in; map `userId` to roles |
| `/api/members?appId=ID` | GET | **Workspace roster** — `{ workspaceId, namespaceId?, members: [{ userId, email, displayName, role }] }` — requires Papr sign-in + app read access; use for role pickers (same `userId` as `/api/access`) |
| `/api/db/query` | POST | **Read only** — `SELECT` / `WITH ... SELECT` on linked SQLite (INSERT/UPDATE/DELETE → **403**) |
| `/api/db/batch` | POST | **Batch reads** — up to 25 `SELECT`/`WITH` statements in one HTTP round trip. Aliases: `/api/db/query-batch`, `/api/db/read-batch`. Response: `{ results: [{ ok, rows?, error? }, ...] }`. **Never mix writes here.** |
| `/api/db/write` | POST | **Single write** — `INSERT`, `UPDATE`, `DELETE`, `REPLACE`, `UPSERT` on linked SQLite (`?` + `params` required for values) |
| `/api/db/write-batch` | POST | **Batch writes** — up to 25 write statements in one HTTP round trip. Response: `{ atomic: false, results: [{ ok, changes?, lastInsertRowid?, error? }, ...] }`. See **Batch semantics** below. |
| `/api/db/exec` | POST | **DDL** — only `CREATE TABLE IF NOT EXISTS ...` (safe schema bootstrap) |
| `/api/jobs/list` | GET | List all jobs (id, name, type, status) |
| `/api/jobs/status/:jobId` | GET | Poll job status |
| `/api/jobs/run` | POST | Trigger a job (fire-and-forget or wait) |

> **`/api/jobs/run` defaults to fire-and-forget** on desktop **and** cloud (`apps.papr.ai`): returns `{ jobId, status: "running" }` immediately. Use `subscribeJobEvents()` / `/api/jobs/events` SSE for progress — **never block** on agent jobs (they can run many minutes). Pass `wait: true` only for short script jobs that finish in seconds.
| `/api/app/backend/:action` | POST | Run an app-defined backend handler (see **App backend** below) |
| `/api/jobs/create` | POST | **Desktop-only:** Create jobs programmatically (same as `create_job` tool) |

> **There is no `/api/memory/*` for mini-apps.** Use `/api/app/backend/:action` handlers that call `POST /v1/memory` / `/v1/memory/search` on the memory server with `PAPR_API_KEY`, or use agent tools (`add_agent_memory`, `search_agent_memory`) from chat/jobs.

> **When a button in a mini-app needs backend work** — use the right layer:
> - **Fast server handler** (API call, small script): `POST /api/app/backend/:action` with handlers in `apps/{appId}/backend/`
> - **Sandbox / agent / heavy ETL / scheduled work**: `POST /api/jobs/run` (normal for share-link users too)
> - **Data reads/writes**: `/api/db/query` and `/api/db/write`
>
> **Do NOT** use `/api/bash/run` from mini-apps — it is disabled. Agents still use the `bash` tool directly.

> **NEW: Mini-apps can CREATE jobs dynamically via `/api/jobs/create` (desktop only)**. Rate limited to 10 jobs/min per app. See "Mini-App Job Creation" section below.

> **CRITICAL:** If a mini-app needs to **INSERT/UPDATE/DELETE**, use **`POST /api/db/write`** or **`POST /api/db/write-batch`**, not `/api/db/query` or `/api/db/batch`. A 403 on `/api/db/query` means you used the read endpoint for a write — switch endpoints; **writes from apps are supported.**

### Batch read/write endpoints (two separate lanes)

**Reads and writes are never mixed in one batch call.** Use the read lane for page-load SELECTs; use the write lane for multiple mutations — but understand transaction limits.

| Lane | Endpoint | SQL allowed | Response |
|------|----------|-------------|----------|
| **Read batch** | `POST /api/db/batch` (aliases: `query-batch`, `read-batch`) | `SELECT`, `WITH ... SELECT` only | `{ results: [{ ok, rows?, count?, error? }, ...] }` |
| **Write batch** | `POST /api/db/write-batch` | `INSERT`, `UPDATE`, `DELETE`, `REPLACE`, `UPSERT` only | `{ atomic: false, results: [{ ok, changes?, lastInsertRowid?, error? }, ...] }` |

**When to use batch:** App mount fires 2+ reads → one `/api/db/batch`. App saves 2+ rows in one user action → `/api/db/write-batch` (or a single `/api/db/write` if only one statement).

**`atomic: false` vs `atomic: true` (write-batch only):**

| Value | Meaning | Supported today? |
|-------|---------|------------------|
| **`atomic: false`** | Each statement commits **independently**. If statement 2 fails, statement 1 may **already be persisted**. Always check **every** `results[i].ok`. | ✅ **Always** — this is the only mode |
| **`atomic: true`** | All statements in one **transaction** on the **same linked database** — all succeed or all roll back. | ✅ Pass `atomic: true` in the request body (same `sourceId` for every statement) |

**Read batch example (page load):**
```typescript
const { results } = await fetch('/api/db/batch', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    statements: [
      { sourceId: 'main', sql: 'SELECT COUNT(*) AS n FROM people WHERE active = 1', params: [] },
      { sourceId: 'main', sql: 'SELECT * FROM cycles ORDER BY started_at DESC LIMIT 1', params: [] },
    ],
  }),
}).then(r => r.json());
// results[0].ok, results[0].rows — per-statement; one may fail without aborting the HTTP call
```

**Write batch example (non-transactional — check each ok):**
```typescript
const { atomic, results } = await fetch('/api/db/write-batch', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    appId,
    atomic: true, // all-or-nothing on one linked database
    statements: [
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    statements: [
      { sourceId: 'main', sql: 'INSERT INTO log (msg) VALUES (?)', params: ['step 1'] },
      { sourceId: 'main', sql: 'UPDATE counters SET n = n + 1 WHERE id = ?', params: [1] },
    ],
  }),
}).then(r => r.json());
// atomic === false always today
if (!results.every((r: { ok: boolean }) => r.ok)) {
  // Partial commit possible — handle rollback in app logic or use backend action instead
}
```

**Wrong paths trap (desktop):** Typo'd URLs like `/api/user/me` or non-existent `/api/db/query-batch` on an **old gateway** may return the SPA HTML shell (200 + `<!DOCTYPE html>`). Valid routes: `/api/db/batch`, `/api/db/query-batch`, `/api/db/read-batch`, `/api/db/write-batch`. Parse responses with `Content-Type: application/json` or check `r.ok` before `.json()`.

---

## Cloud hosting (automatic — ready)

When **Cloud Sync** is enabled (default), Paprwork syncs mini-app source to **per-app GitHub repos** (Sync V3) and **registry linked databases** to Turso via Plan A replica sync (`attach_database` / `data-sources.json`). **Cloud publishing is also on by default**: after sync, each mini-app is automatically published to **`https://apps.papr.ai`** with **private** access (Papr account required). This pipeline is **production-ready** — agents do not run a separate deploy.

### What happens automatically

| Step | Agent action |
|------|--------------|
| App source → private GitHub repo | None — edit files under `$PAPR_HOME/apps/{appId}/` as usual |
| `data-sources.json` → Turso replicas | **`attach_database`** / `link_app_data_source({ dbId })` before `/api/db/*` |
| Publish URL on `apps.papr.ai` | None — runs after GitHub + Turso sync succeed |

**Without a linked source in `data-sources.json`**, cloud `/api/db/*` fails — the Cloud App Host only serves registered databases. Use `attach_database` before the app calls `/api/db/*`.

### Desktop vs cloud capabilities

Build with relative `/api/...` paths — never hardcode `localhost:18789`.

| Capability | Desktop gateway | Cloud (`apps.papr.ai`) |
|------------|-----------------|------------------------|
| `/api/db/schema`, `/api/db/query`, `/api/db/batch`, `/api/db/write`, `/api/db/write-batch`, `/api/db/exec` | ✅ Local SQLite | ✅ Turso — **same contract, same app code** |
| `/api/db/*` | ✅ | ✅ on `apps.papr.ai` |
| `/api/app/backend/:action` | ✅ local subprocess | ✅ Cloud App Host edge subprocess (handlers in `apps/{appId}/backend/`) |
| `/api/jobs/list`, `/api/jobs/status`, `/api/jobs/run`, `/api/jobs/events` | ✅ | ✅ on `apps.papr.ai` — **including share links** (requires `canRead`) |
| `/api/bash/run` | ❌ **Disabled for mini-apps** | ❌ **Disabled for mini-apps** |
| `/api/access` | ✅ always `isOwner: true` | ✅ `isOwner` when publisher signed in |
| `/api/jobs/create` | ✅ | ❌ **Desktop-only** — create jobs locally; they sync via git |
| `window.paprAPI` (`chat.open`, `shell`, etc.) | ✅ Electron iframe | ❌ **Desktop-only** — not injected on cloud URLs |

### Open chat from a mini-app button (desktop)

When the user wants **"Ask Agent"**, **"Get Help"**, or a conversational flow from an app button:

| Goal | Pattern |
|------|---------|
| Open main Paprwork chat (new tab, optional composer draft) | `await window.paprAPI.invoke('chat.open', { message: '…' })` |
| Silent background AI (no chat UI) | `POST /api/jobs/run` → agent job |
| Sidebar MiniChat sub-agent | ❌ **Not from app code** — `delegate_task` is main-agent-only |

**Common agent mistake:** Saying "mini-apps can't open chat because they're sandboxed." **Wrong.** Sandbox blocks `window.open()` and native clipboard — **not** `window.paprAPI`. Use `chat.open` for conversational buttons; use `/api/jobs/run` when the user should not leave the app.

```javascript
// "Discover segments" / "Ask agent" button — desktop Paprwork only
document.getElementById('discover-btn').addEventListener('click', () => {
  window.paprAPI.invoke('chat.open', {
    message: 'Help me discover ICP segments for my business. Ask about my product, market, and goals.',
  });
});
```

### App backend (`apps/{appId}/backend/`)

Lightweight server handlers for share-safe API calls and small scripts — **not** full workspace jobs.

```
apps/{appId}/backend/
  manifest.json          ← declares actions
  fetch_attention_calls.py
```

**Runtimes:** `python` (`.py`), `node` (`.js` / `.mjs` / `.cjs`), `typescript` (`.ts` — transpiled with esbuild at invoke). Cloud App Host already includes Node 24 + Python 3.

**manifest.json (v1):**
```json
{
  "version": 1,
  "actions": {
    "fetch-attention-calls": {
      "handler": "fetch_attention_calls.py",
      "runtime": "python",
      "keys": ["RR_ATTENTION_API_KEY"],
      "timeoutMs": 120000
    },
    "save-invoice": {
      "handler": "save_invoice.py",
      "runtime": "python",
      "sourceId": "billing",
      "timeoutMs": 30000
    }
  }
}
```

**Linked databases (multi-DB):** Same model as frontend `/api/db/*` — name the DB explicitly.

1. `create_database` → `attach_database({ appId, dbId, alias: "billing" })` (repeat for each DB)
2. Set `"sourceId": "billing"` on the action in `manifest.json`, **or** pass `params: { sourceId: "billing", ... }` from the frontend (overrides manifest)
3. Gateway injects **every** linked source as `PAPR_DB_{KEY}*` env vars; `APP_DB` / `PAPR_DB_URL` point at the **active** source

**Python handler (`backend/papr_db.py` scaffolded on app create):**
```python
from papr_db import connect, query, write

con = connect("billing")  # alias — required when 2+ linked DBs; connect() = active source
rows = query(con, "SELECT id, amount FROM invoices WHERE paid = ?", [0]).rows  # list of plain dicts
new_id = write(con, "INSERT INTO invoices (amount) VALUES (?)", [100]).last_insert_rowid
changed = write(con, "UPDATE invoices SET paid = 1 WHERE id = ?", [new_id]).changes
```

**Use only `query()` and `write()`.** Every backend call — desktop and cloud — goes through the gateway (the sync engine owns the database file), so:
- reads: `query(con, sql, params).rows` → list of plain dicts (`row["name"]`)
- writes: `write(con, sql, params)` → `.changes`, `.last_insert_rowid`
- don't write sqlite3-style code (`con.execute(...).fetchall()`, cursors, `dict(zip(cols, row))`) — it is emulated, not real sqlite3
- no `RETURNING` (use `.last_insert_rowid`, then `query()` the row), no schema changes (migrations), no transactions across calls (frontend `/api/db/write-batch` with `atomic: true`)
- never `sqlite3.connect(APP_DB)`

**Node/TS handler:** No `papr_db` equivalent — use **Python** for SQL backend actions, or keep DB access in the frontend via `/api/db/query` and `/api/db/write`.

**❌ NEVER:** parse `data-sources.json` manually or grep keychain for DB paths — use injected env vars only.

**Frontend:**
```javascript
const res = await fetch('/api/app/backend/fetch-attention-calls', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ params: { limit: '50' } }),
});
const { stdout, stderr, exitCode } = await res.json();
```

Handlers receive **`PAPR_ACTION_PARAMS`** (JSON string of all merged params), **`PAPR_PARAM_{key}`** (one env var per param — e.g. `passcode` → `PAPR_PARAM_passcode`), vault keys as env vars, and when signed in **`PAPR_CALLER_USER_ID`** / **`PAPR_CALLER_EMAIL`** (top-level env). **There is no `PAPR_PARAMS_JSON`.** Gateway **overwrites** spoofed identity in merged params too — `PAPR_PARAM_PAPR_CALLER_USER_ID` equals the session id (fail-safe). Prefer top-level `PAPR_CALLER_USER_ID` for ACL; never trust client `userId` / `role` params. Print JSON to stdout (Python: `json.dump`, Node/TS: `console.log(JSON.stringify(...))`).

#### Webhooks into a backend action (published apps)

Let an outside system (Salesforce Flow / Outbound Message, Stripe, GitHub, Slack, Zapier…) **push** into the app instead of polling. Add `webhook` to one action:

```json
"sf-opportunity-changed": {
  "handler": "sf_opportunity_changed.py",
  "runtime": "python",
  "sourceId": "board",
  "keys": ["SF_CLIENT_ID", "SF_CLIENT_SECRET"],
  "timeoutMs": 60000,
  "webhook": {
    "methods": ["POST"],
    "verify": { "type": "token", "key": "SF_HOOK_SECRET", "header": "x-papr-hook-token" },
    "deliveryIdHeader": "x-delivery-id"
  }
}
```

URL after publish: `https://apps.papr.ai/hooks/{namespaceId}/{slug}/{action}`.

**`verify` is required** — pick what the sender supports:

| type | sender | fields |
|---|---|---|
| `token` | anything that can set a header (Salesforce Named Credential, Zapier) | `header` (preferred) or `query`, optional `prefix` (e.g. `"Bearer "`) |
| `hmac-sha256` | generic signed payloads | `header`, `encoding` hex\|base64, optional `prefix` |
| `github` | GitHub | — (uses `X-Hub-Signature-256`) |
| `stripe` | Stripe | optional `toleranceSec` (30–900, default 300) |
| `slack` | Slack | optional `toleranceSec` |

Security model (what the platform guarantees — don't re-implement it in the handler):
- `verify.key` is an **owner** vault key (declare it with `credentialScope: owner` in requirements). Memory checks the signature; the secret is **never** passed to the handler and must **not** be listed in `keys`.
- Webhook actions only run from `/hooks/…`; `/api/app/backend/<action>` refuses them. `/hooks/…` refuses ordinary actions.
- The run has **no caller**: shared linked databases only (per-user DBs, `:caller_id`, user-scoped keys all refuse). `acl` other than `public` and `runsOn: "mac"` are rejected.
- Body ≤ 1 MB, timeout ≤ 240 s, rate-limited per hook and per IP. With `deliveryIdHeader` (or Stripe/Slack signatures) repeat deliveries are acknowledged without re-running; a failed run is released so the sender's retry runs again.
- Refusals return only a status code. Handler `stderr` never reaches the sender.

Handler env: `PAPR_WEBHOOK=1`, `PAPR_WEBHOOK_METHOD`, `PAPR_WEBHOOK_HEADERS` (JSON, credentials removed), `PAPR_WEBHOOK_QUERY` (JSON), `PAPR_WEBHOOK_BODY_FILE` (exact bytes), `PAPR_WEBHOOK_BODY` (≤ 64 KB only), `PAPR_WEBHOOK_DELIVERY_ID`. Stdout JSON becomes the 200 response; non-zero exit → 500.

```python
import json, os
from papr_db import connect, write

event = json.loads(open(os.environ["PAPR_WEBHOOK_BODY_FILE"], "rb").read())
con = connect("board")
write(con, "INSERT INTO sb_opps (id, stage, updated_at) VALUES (?, ?, ?) "
           "ON CONFLICT(id) DO UPDATE SET stage = excluded.stage, updated_at = excluded.updated_at",
      [event["Id"], event["StageName"], event["LastModifiedDate"]])
print(json.dumps({"ok": True}))
```

Treat the payload as a **hint**: re-read the record from the source API when it matters (a valid signature proves who sent it, not that it is current). Writes are idempotent upserts keyed on the source id.

**Setup checklist (in this order — skipping a step gives a bare 404):**
1. Add the `webhook` block to the action in `backend/manifest.json` and write the handler.
2. Declare the secret as an **owner** key: `declare_app_keys({ appId, keys: [{ name: "SF_HOOK_SECRET", purpose: "Checks that deliveries really come from Salesforce", provider: "owner", required: true }] })`. Declared as `user` (or not declared) → every delivery is refused with 404. `validate_app` flags this.
3. The user puts the secret value in **Settings → Integration Keys** under that exact name (never paste it in chat). For token/hmac types they generate it (e.g. `openssl rand -hex 32`) and paste the same value into the sender; for GitHub/Stripe/Slack they copy the signing secret from that service.
4. **Publish** (or publish again). Memory learns which keys are owner keys only on publish, so adding a webhook to an app that is already live does nothing until the next publish.
5. Give the user the URL `https://apps.papr.ai/hooks/{namespaceId}/{slug}/{action}` (from the publish result's `shareUrl` host + namespace + slug) and tell them which header carries the token/signature. Webhooks only work on the published app — the desktop preview has no `/hooks` route.
6. Test: one correctly signed request should return the handler's JSON; an unsigned one returns 401.

Not a webhook: if the outside system can be **polled** on a schedule, or the "event" comes from the user's own Mac, use a scheduled job instead.

**Older apps:** may lack `backend/` entirely — `POST /api/app/backend/:action` returns ENOENT on manifest (route exists). Scaffold `manifest.json` + handler before first use. New apps get this from `create_app`.

**Three different “requirements” (do not conflate):**

| Artifact | Purpose |
|----------|---------|
| `job.json` → `requirements: []` | Python/Node **packages** for the job venv |
| `Jobs/{id}/runtime.json` → `{ "python": [], "node": [], "tools": ["jq"] }` | Extra packages + **system tools** (installed on desktop and in the cloud sandbox) |
| `job.json` → `requiredKeys: []` | **Runtime** env injection when the job runs (desktop + cloud sandbox) |
| `apps/{appId}/requirements.json` | **Publish vault catalog** for `apps.papr.ai` (who may receive which integration keys) |
| `apps/{appId}/papr-cloud-dependencies.json` | **Cross-app / database** install deps for community publish — **not** API keys |

**Gateway from job code:** read `PAPR_GATEWAY_URL` (always set: desktop = local gateway, cloud = the sandbox's loopback). Prefer `papr_db` / `papr_llm` / `papr_files` / `papr_notify` over raw HTTP. In cloud runs only `/api/db/*`, `/api/llm/complete` and `/health` exist; other routes (`/api/jobs/run`, `/api/bash/run`, `/api/workspace/*`) are desktop-only and make the job local-only.

**Vault key injection (do not reverse-engineer):**
1. User stores keys in **Settings → Integration Keys** (syncs to cloud vault on publish). Teammates who install the app and need the same key: the owner sets **Who can use it** to Selected members / Team / Organization on that key, and it shows up as a read-only mirror for them under the same name. Never route keys through Bitwarden, chat or email.
2. **Backend handlers:** list exact key names in **backend/manifest.json** `"keys": ["RR_ATTENTION_API_KEY"]` (per-action allowlist).
3. **Linked jobs (buttons → `/api/jobs/run`):** declare `requiredKeys: ["RR_ATTENTION_API_KEY"]` in **job.json** and read `os.environ["RR_ATTENTION_API_KEY"]` (or add `${RR_ATTENTION_API_KEY}` in the job **command** so publish auto-detection sees it).
4. **Declare every key:** `declare_app_keys({ appId, keys: [{ name, purpose, provider: "owner" | "user", required }], notKeys: [...] })`, or pass the same objects as job `requiredKeys`. This writes **apps/{appId}/requirements.json**, which is what visitors see on apps.papr.ai. **Nothing is auto-synced any more:** `validate_app` reports an error until every key found in backend/manifest.json and linked jobs is declared. Publish does not block; until declared, keys publish as owner keys (visitors are never asked for them).
   - `purpose`: one plain sentence a visitor reads ("Writes your drafts with your own OpenAI account"). No env var names.
   - `provider: "owner"`: the publisher supplies it (app secrets, shared config, a paid API the publisher pays for). `"user"`: each visitor connects their own account (their LinkedIn session, their Notion).
   - `required: false` when the app still works without it. Visitors can always skip; only features that need a missing key fail.
   - `notKeys`: `${NAME}` job parameters that are not secrets (`${TASK}`, `${CAMPAIGN_JSON}`).
   - For a paid API, if you don't know who should pay, **ask the user once**. Don't guess.
5. Gateway injects as env vars — handler/job uses `os.environ[...]` or `process.env`.
6. **Never** grep keychain, read `custom-keys.json`, or call `get_key` / `/api/keys` — those are agent-only.
7. Cloud error "No matching catalog requirements" → **Sync now** / republish (catalog out of date), not more keychain debugging.
8. **`validate_app`** reports `app-keys-undeclared` (an error: edits report BUILD FAILED until declared) with each name, where it was found, and a suggestion (in your vault → probably owner; not credential-shaped → probably a parameter).

**Frontend body shape:** `{ appId, params: { limit: "50" } }` — nested `params` required (`PAPR_ACTION_PARAMS`).

**Publishable browser keys:** `POST /api/credentials/client-keys` + `clientAccess: "client"` in requirements.json — not manifest `keys`.

**Backend vs jobs vs chat (wire buttons correctly):**

| Need | Use | Do NOT |
|------|-----|--------|
| Fast API call, small script, vault secret | `POST /api/app/backend/:action` | LLM/agent loops in backend |
| User should **talk to the agent** ("Ask Agent", discovery wizard) | `window.paprAPI.invoke('chat.open', { message })` (desktop) | Say "no iframe API"; `delegate_task` from app code |
| AI analysis in background, user stays in app | `POST /api/jobs/run` → **agent job** | OpenAI/Anthropic in `backend/` handler |
| Heavy ETL, long scripts, schedules | `POST /api/jobs/run` → python/node/bash job | Backend (600s cap, edge subprocess) |
| Publishable/public API key (browser-safe) | `POST /api/credentials/client-keys` then `fetch(thirdPartyUrl)` | `/api/bash/run` (always disabled); hardcoding vault values |

**Rule:** Backend = one-shot handler (<2 min, no LLM). Jobs = agent work, schedules, sandbox/heavy work. App buttons calling agent jobs via `/api/jobs/run` is **normal** and works on share links.

**Call rate — backend actions are not a keystroke channel.** Each call starts a Python process on a shared host. Cloud limits per signed-in user per app: **60 calls/min** and **8 running at once** (rolling out: logged now, then `429` with `Retry-After` — handle it).

| Pattern | Do | Don't |
|---|---|---|
| Typed content (drafts, notes, plans) | `papr.autosave(key, { save })`: local copy every edit, server save after ≥2s idle / blur / pagehide, one in flight, latest wins | Call a backend action from `oninput`/`onkeyup`, or a <2s debounce |
| Saves vs slow work | Separate actions: `plan-save` (`timeoutMs` ≤ 10000) and `plan-ai` (long) | One action for quick saves *and* AI turns with a 150s timeout |
| Refresh | `subscribeJobEvents({ onDbChanged })`, or poll ≥10s and pause while `document.hidden` | `setInterval(…, 2000)` hitting a backend action |
| Fan-out on load | One `load` action that returns everything the view needs | 8 parallel actions per page view |
| Live multi-user editing | See **Live collaboration** below (sync deltas, not whole documents) | Re-send the whole document on every change |

`validate_app` flags these as `backend-call-on-input`.

```ts
import { papr } from '/__papr__/papr-sdk.ts';
const plan = await loadPlan(id);                // { body, version } from your load action
const saver = papr.autosave(`plan:${id}`, {
  idleMs: 3000,
  version: plan.version,                        // version check: never silently overwrite
  save: async (s, { baseVersion }) => {
    const r = await fetch('/api/app/backend/plan-save', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: { id, body: JSON.stringify(s), baseVersion: String(baseVersion) } }) });
    if (!r.ok) throw Object.assign(new Error(String(r.status)),
      { status: r.status, retryAfterSec: Number(r.headers.get('Retry-After')) || undefined });
    return (await r.json()).stdout;             // { version } or { conflict: true, version }
  },
  onStatus: (st) => (statusEl.textContent = { saved: 'Saved', error: 'Retrying…', conflict: 'Changed elsewhere' }[st] ?? 'Saving…'),
  onConflict: ({ serverVersion }) => askReloadOrKeep({
    reload: () => { saver.takeTheirs(serverVersion); location.reload(); },
    keep: () => saver.keepMine(serverVersion),
  }),
});
editor.oninput = () => saver.change(readForm());
const draft = saver.restore();                  // { state, stale } — if stale, ask before using it
```

Save action (one statement makes it safe): `UPDATE plans SET body=?, version=version+1 WHERE id=? AND version=?` — 0 rows changed → print `{"conflict": true, "version": <current>}`; else `{"version": <new>}`. Add an `INTEGER NOT NULL DEFAULT 0` `version` column to editable tables.

**Live collaboration (several people editing the same thing):** autosave with `version` turns overwrites into a visible conflict — right when one person edits a doc at a time. For real-time co-editing don't build it on backend actions: it needs a persistent connection per document and merge-able edits (CRDT, e.g. Yjs). Ask the platform team before building one; see docs/LIVE_COLLAB_ARCHITECTURE.md.

### Papr Memory from mini-apps (no `/api/memory/*`)

Mini-apps **cannot** call `memory.papr.ai` from the browser (API keys must stay server-side). There is **no** `/api/memory/add`, `/api/memory/search`, or `/api/memory/graph` gateway route — those URLs will 404.

| Who | How to access Papr Memory |
|-----|---------------------------|
| **Agent (chat/tools)** | `add_agent_memory`, `search_agent_memory`, `query_memory_graph` — gateway uses owner `PAPR_API_KEY` from keychain |
| **Mini-app browser** | ❌ Never `fetch('https://memory.papr.ai/...')` or `/api/memory/*` |
| **Mini-app backend** | ✅ `POST /api/app/backend/:action` — handler calls **`POST /v1/memory`**, **`POST /v1/memory/search`**, or **`POST /v1/graphql`** with `PAPR_API_KEY` in manifest `keys` |
| **Agent jobs** | ✅ `type: "agent"` jobs with memory tools, or jobs with `memoryPolicy` |

**Example backend handler (`backend/papr_memory.py`):**
```python
# manifest.json keys: ["PAPR_API_KEY"]
# Calls POST https://memory.papr.ai/v1/memory with X-API-Key header
```

**Example frontend:**
```javascript
await fetch('/api/app/backend/save-to-memory', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    appId,
    params: {
      content: summary,
      category: 'context',
      role: 'assistant',
      customMetadata: JSON.stringify({ audit_id: '123' }),
    },
  }),
});
```

**Requirements:** Add `PAPR_API_KEY` to `requirements.json` (`credentialScope: "owner"`, `clientAccess: "server"`) and republish after adding backend keys. Owner must be logged in with Papr (Settings → Papr login).

**`/api/cloud/*`** proxies to memory server **`/v1/cloud/*`** only (repos, vault, publish) — **not** memory CRUD. Do not use it for add/search.

### Mini-app ↔ job communication (cloud-safe — REQUIRED for published apps)

On **desktop**, a job and mini-app share the same machine — `/tmp/foo.json` can work during dev. On **`apps.papr.ai`**, **job runs use an isolated sandbox** — no shared filesystem with the browser or app-backend runner.

**❌ NEVER use `/api/bash/run` or `/tmp` file handoffs between job and app:**
```javascript
// WRONG — bash disabled for mini-apps; /tmp does not bridge sandboxes on cloud
await fetch('/api/bash/run', { body: JSON.stringify({ command: 'cat /tmp/result.json' }) });
```

**✅ Use instead:**

| Need | Pattern |
|------|---------|
| Pass mode/params to job | `/api/jobs/run` with `params: { KEY: 'value' }` → job reads `os.environ['KEY']` |
| Job output → mini-app UI | Job writes via **`writeDbIds`** → **`PAPR_DB_*`**; app reads/writes via **`/api/db/query`** / **`/api/db/write`** with **`sourceId`** |
| Live progress | `subscribeJobEvents({ onStatusChanged, onProgress })` — not SQL polling |
| One-shot API / small server script | **`/api/app/backend/:action`** — handler in `backend/` |
| Heavy ETL, agent work, schedules | **`/api/jobs/run`** |

Jobs with **`writeDbIds`** receive **`PAPR_DB_{ALIAS}`** pointing at registry databases. Create app-facing tables there — both desktop and cloud see the same data through `/api/db/*` with matching **`sourceId`**.

### Do NOT manually deploy to Vercel/Netlify/custom domains

Papr auto-publish is the supported cloud path (source from git + Cloud App Host API). Manual static deploys often ship an incomplete API (e.g. only `/api/query`, no `/api/db/write`). If writes 404 on a custom URL, the deployment is wrong — **do not** shim INSERTs through `/api/db/query`. On `apps.papr.ai`, `/api/db/write` is available and returns `{ changes, lastInsertRowid }`.

Users can opt out globally in **Settings → Privacy → Cloud Sync**, or per-app under **Sync Status → Cloud links** (disable **Auto** or turn the link **Off**). Do not add Turso credentials, cloud URLs, or publish steps to agent plans.

### Cloud debugging (agent tools)

When a published app misbehaves on `apps.papr.ai` — stale data, missing job runs, sync drift — use **cloud observability tools** (NOT Memory API; Memory stores content snapshots, not sync/job infra).

| Tool | Purpose |
|------|---------|
| `get_cloud_sync_status({ appId?, jobId?, includeJobLogs? })` | **Start here** — GitHub folder sync, Turso status (legacy + replica fields: `pendingPush`, `migrationConflict`, `online`), publish links, `desktopAwake`, `pendingCloudRuns`, local job status/logs |
| `papr_db_sync_status` / `papr_db_push` / `papr_db_pull` / `repair_cloud_sync` | Plan A registry DB row sync — use when `turso.sources[].syncMode === "replica"` |
| `query_cloud_turso({ sql, jobId \| tursoDatabase \| appId+alias })` | Read-only SQL on Turso replica — verify cloud rows match local |
| `inspect_cloud_repo({ action: "read"\|"list", relativePath?, prefix? })` | Read/list files on GitHub (e.g. `apps/{id}/dist/app.js`, `Jobs/{id}/job.json`) |
| `push_cloud_sync({ appId? })` | Force git + Turso push (Publish / Publish changes equivalent); replica DBs pushed via replica path |

**Diagnose → fix → verify:**

```
1. get_cloud_sync_status({ appId, jobId })     # what's wrong?
2. push_cloud_sync({ appId })                # if github/turso pending
3. update_job / edit_file                    # if job/code wrong
4. run_job({ jobId })                        # re-run locally
5. get_cloud_sync_status({ appId, jobId })   # confirm fixed
```

**Job stuck on cloud — two paths (do not conflate):**

**A. Published app `POST /api/jobs/run` (Run now, share-link visitors)** — runs in **Cloud App Host sandbox** on `apps.papr.ai`. Desktop can be asleep. If stuck:
1. `inspect_cloud_repo({ appId, action: "list", prefix: "jobs/" })` — job code reached GitHub app repo?
2. Vault keys synced while desktop was awake? Cloud cannot read desktop keychain.
3. Job type not `local-only` / LinkedIn CDP?
4. Check Turso/DB via `query_cloud_turso` if job writes to linked DB.

**B. Scheduled jobs / memory scheduler when desktop heartbeat is stale** — may defer to desktop or queue in `pendingCloudRuns`:
1. Call `get_cloud_sync_status({ appId, jobId, includeJobLogs: true })`
2. Check `desktopHeartbeat.desktopAwake` — if `false` and job is in `pendingCloudRuns`, user must open Paprwork
3. Check `jobs.githubRecords` — confirms job definition reached GitHub
4. Check `turso.sources` — read **`syncMode` first**. `syncMode: "replica"` + `pendingPush` / `pendingOps` > 0 = normal Plan A unpushed local DML (including new post-replica apps) — run Publish changes or `papr_db_push`; **not** legacy CDC. `syncMode: "legacy"` = old workspace-log CDC until cutover. `migrationConflict` → `papr_db_migration_parity` + `papr_db_reconcile_sync` (not `merge_lww`).

**Migration ledger duplicates:** Legacy rows may show both `0001_init` and `0001_init.sql`. Harmless for schema (same migration) but can false-flag `ledgerPaired: false`. Fix: `papr_db_reconcile_sync({ dbId, action: "dedupe_migration_ledger" })` then re-check parity.

**Turso vs local mismatch:** `query_cloud_turso({ appId, alias, sql: "SELECT COUNT(*) FROM your_table" })` and compare to `read_app_data_health` or `papr_db_sync_status` — **never** bash `sqlite3` on registry replica DB files (bash blocks this; WAL wedge risk).

**Teammate's copy fails with "Can't reach the team's data … different database":** usually a bad link (one of the publisher's link names pointing at another database) in that copy's `data-sources.json`. Follow `CLOUD_VS_DESKTOP_GUIDE.md` → "Team copy can't reach the team's data". Don't delete databases and don't ask the publisher to republish.

**Do NOT use** `turso` CLI, `apps.papr.ai/api/db/query` from bash, or Memory API for cloud ops debugging — use the tools above (they use Papr credentials correctly).

---

## Verifying the Gateway API (do this before concluding an endpoint doesn't exist)

The Paprwork gateway is a real Express REST server running at `http://localhost:18789`. All API routes return **JSON**. The SPA catch-all returns `index.html` only for unknown paths.

**Critical diagnostic rule: if you `fetch()` an API path and get back HTML, you hit the SPA catch-all. That means the route doesn't exist — NOT that there is no API.**

Before building any workaround, verify the gateway is alive:

```javascript
// Always check /health first
const res = await fetch('/health');
const body = await res.json(); // → { status: "ok", timestamp: 1234567890 }
```

If `/health` returns JSON, the gateway is running and the API works. Then test the specific endpoint:

```javascript
// This always returns JSON (not HTML):
const res = await fetch('/api/jobs/list');
const { jobs } = await res.json(); // → { jobs: [...], count: N }
```

### ❌ Never do these when you need mini-app → backend communication

```javascript
// WRONG: building a separate HTTP server job as a bridge
create_job({ name: "regen-bridge", type: "node", command: "node bridge-server.js" })
// → fragile, port conflicts, extra process to manage, completely unnecessary

// WRONG: writing request files and polling them
window.__papr_write_file(...)   // doesn't exist
localStorage.setItem('regenRequest', threadId)  // agent can't read localStorage

// WRONG: hitting an unknown path and assuming there's no API when you get HTML
fetch('/api/regen') // → HTML (SPA catch-all) → "no REST API" (WRONG conclusion)

// WRONG: using webview_execute to test or inject API calls into a live app
webview_launch_app({ appId })
webview_execute({ script: "fetch('/api/jobs/run', ...)" })  // ← DO NOT do this
// → webview_execute is for visual inspection only, not for wiring up API calls
// → just edit the app source file directly — no need to verify via webview first
```

### ✅ Always do this instead

```javascript
// RIGHT: use the built-in gateway APIs directly in app code
fetch('/api/jobs/run', { method: 'POST', body: JSON.stringify({ jobId: 'my-job' }) })
fetch('/api/bash/run', { method: 'POST', body: JSON.stringify({ command: 'sqlite3 ...' }) })
fetch('/api/db/query', { method: 'POST', body: JSON.stringify({ sql }) })
fetch('/api/db/write', { method: 'POST', body: JSON.stringify({ sql, params }) })
```

### ✅ Testing endpoints before wiring them into the app

If you want to verify an endpoint works before writing app code, use `bash` with `curl` — NOT `webview_execute`. The gateway is just localhost:

```bash
# Verify gateway is up
curl -s http://localhost:18789/health

# Test /api/jobs/list
curl -s http://localhost:18789/api/jobs/list | python3 -m json.tool

# Test /api/jobs/run (fire-and-forget)
curl -s -X POST http://localhost:18789/api/jobs/run \
  -H 'Content-Type: application/json' \
  -d '{"jobId":"YOUR_JOB_ID"}' | python3 -m json.tool

# Test /api/bash/run
curl -s -X POST http://localhost:18789/api/bash/run \
  -H 'Content-Type: application/json' \
  -d '{"command":"echo hello"}' | python3 -m json.tool

# Test /api/db/query
curl -s -X POST http://localhost:18789/api/db/query \
  -H 'Content-Type: application/json' \
  -d '{"appId":"YOUR_APP_ID","sql":"SELECT COUNT(*) FROM threads"}' | python3 -m json.tool
```

Or as a one-liner Node script if you prefer:

```bash
node -e "
fetch('http://localhost:18789/api/jobs/list')
  .then(r => r.json())
  .then(d => console.log(JSON.stringify(d, null, 2)))
"
```

**Rule:** use `bash` + `curl` to test, then write the working code into the app. Never use `webview_execute` for this — it's for visual inspection only.

---

## Editing App Source Files: Which Tool to Use?

> **Note:** This section is about **source code** in `apps/{id}/`. For **large binaries** (video, PDF >10MB), use **App Files** — see `APP_FILES_GUIDE.md`.

**One patch tool for all paths:** `edit_file({ path, oldString, newString })`. When `path` is under `$PAPR_HOME/apps/{appId}/…`, Paprwork automatically runs the same mini-app pipeline as before (esbuild + `validate_app` + `_verifyReminder`). You do not call `edit_app_file` — that name is legacy-only for old sub-agent profiles.

### Use `edit_app_file_lines` (RECOMMENDED for multi-line blocks)

**When:** Making any code changes — HTML structure, JavaScript functions, CSS blocks

**Why:** Line-based editing is more reliable:
- No string matching issues (line numbers are unambiguous)
- Works with special characters, escape sequences, whitespace
- Better error messages show exactly what went wrong
- Tells you how line numbers shifted after the edit

**Workflow:**
```javascript
// 1. Read file to see line numbers
read_app_file({ appId: "abc-123", filename: "index.html" })
// Returns numbered lines like: "45|    <div class='old-structure'>..."

// 2. Replace lines 45-60 with new structure
edit_app_file_lines({
  appId: "abc-123",
  filename: "index.html",
  startLine: 45,
  endLine: 60,
  newContent: `    <div class="new-structure">
      <span>Updated content</span>
    </div>`
})

// Returns: { linesRemoved: 16, linesAdded: 3, netChange: -13, tip: "..." }
```

### Use `edit_file` (simple string replacements)

**When:** Changing a simple string value, URL, or variable that appears once

**Why:** Faster for obvious one-off changes like:
- Updating an API endpoint URL
- Changing a hardcoded value
- Replacing a class name that appears in one place

**Workflow:**
```javascript
// Quick replacement - no line numbers needed
edit_file({
  path: "$PAPR_HOME/apps/abc-123/app.js",
  oldString: "const API_URL = 'http://localhost:3000'",
  newString: "const API_URL = 'http://localhost:18789'"
})
// Mini-app path → esbuild + validate_app run automatically after the patch
```

**⚠️ Limitations:**
- Fails if string doesn't match exactly (including whitespace)
- Replaces only first occurrence
- Poor error messages when string not found
- Doesn't handle escape sequences well

### Decision Tree

```
Need to edit app file?
├─ Changing HTML structure / JS function / CSS block?
│  └─ Use edit_app_file_lines (read file first for line numbers)
├─ Replacing simple text that appears once?
│  └─ Use edit_file with path $PAPR_HOME/apps/{appId}/{filename}
└─ Complex multi-step refactor?
   └─ Use bash with sed/awk OR multiple edit_app_file_lines calls
```

---

## How Mini-Apps Read from SQLite Databases

Mini-apps are static HTML/JS/CSS served from `http://localhost:18789/apps/<appId>/`. Because they run on the **same origin** as the gateway, they can freely `fetch()` the gateway's REST API — including a built-in SQLite query endpoint.

### Step 1 — Link the data source

```javascript
// Agent calls this tool after the job has run:
link_app_data_source({ appId: "...", jobId: "..." })
```

This creates `data-sources.json` in the app folder (synced to git). **Required for cloud DB** — without it, `/api/db/*` on `apps.papr.ai` has no linked Turso databases.

### Step 2 — Inspect the schema (optional)

```javascript
// App or agent can call:
const res = await fetch('/api/db/schema');
const { sources } = await res.json();
// sources[0].tables → [{ table: "threads", columns: [...] }]
```

### Step 3 — Query in app JavaScript

```javascript
// Anywhere in the app's .ts / .js files:
async function loadData() {
  const res = await fetch('/api/db/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      appId: 'APP_ID_HERE',          // hardcode the appId
      sql: 'SELECT * FROM threads ORDER BY score DESC LIMIT 50',
      // sourceId: 'alias'           // optional — picks first source if omitted
      // params: [value1, value2]    // optional — bound params for ? placeholders
    })
  });
  const { rows, columns, count } = await res.json();
  return rows;
}
```

### Security rules enforced by the gateway

- **`/api/db/query` is read-only**: only `SELECT` and `WITH ... SELECT`. Any INSERT/UPDATE/DELETE on this route returns HTTP 403 — use **`POST /api/db/write`** for mutations.
- **`/api/db/write`**: only `INSERT`, `UPDATE`, `DELETE`, `REPLACE`, `UPSERT`; bound parameters required for user-supplied values.
- **Scoped**: only databases registered via `link_app_data_source` for that specific `appId` are accessible.
- **No path traversal**: the db path is taken from the stored data-source record, not from the request.
- **No row-level security**: the gateway runs whatever SQL the app sends. **You** must filter rows (see below).

### Backend caller identity — NOT row-level SQL (common mistake)

**This is not** SQL injection of \`papr_current_user()\` and **not** restricted \`/api/db/query\`. Probing \`SELECT papr_current_user()\` or \`/api/db/action\` will fail — those do not exist.

**This is:** \`POST /api/app/backend/{actionName}\` runs your handler in \`apps/{appId}/backend/\` with env \`PAPR_CALLER_USER_ID\` set from the Papr session (desktop + cloud). Your Python/Node handler enforces ACL; generic \`/api/db/*\` stays unchanged.

| Question | Answer |
|----------|--------|
| Endpoint? | \`POST /api/app/backend/claim-passcode\` (action must be in \`manifest.json\`) |
| Where is user id? | \`os.environ["PAPR_CALLER_USER_ID"]\` in handler — **not** \`params.userId\` |
| Does \`/api/db/query\` filter rows? | **No** — still runs any SELECT the client sends |
| Desktop owner exempt? | Owner still has full \`/api/db/*\`; ACL lives in backend handlers for visitors |
| How to verify? | Scaffold \`backend/manifest.json\` + \`ping.py\` if missing (ENOENT ≠ 404). \`curl POST .../api/app/backend/ping\` with spoofed \`PAPR_CALLER_USER_ID\` in params → \`stdout.callerUserId\` = real session id; \`PAPR_PARAM_PAPR_CALLER_USER_ID\` also overwritten |

**Minimal manifest (required before verify — \`version\` is numeric \`1\`, field is \`handler\` not \`entry\`):**
\`\`\`json
{
  "version": 1,
  "actions": {
    "ping": {
      "handler": "ping.py",
      "runtime": "python",
      "timeoutMs": 10000
    }
  }
}
\`\`\`

**Handler params:** \`PAPR_ACTION_PARAMS\` (JSON) + \`PAPR_PARAM_{key}\` per param. **No** \`PAPR_PARAMS_JSON\`. Identity keys in params are overwritten (fail-safe — \`PAPR_PARAM_PAPR_CALLER_USER_ID\` = session id).

\`\`\`bash
curl -s -X POST http://localhost:18789/api/app/backend/ping \\
  -H "Content-Type: application/json" \\
  -d '{"appId":"YOUR_APP_ID","params":{"PAPR_CALLER_USER_ID":"fake"}}'
\`\`\`

### Data isolation & owner admin (`GET /api/access`)

**Publish access ≠ data isolation.** `public_read` controls who can open the app — not which rows they see. The platform does not inject `WHERE` clauses.

**Check caller identity at app startup:**

```javascript
const access = await fetch('/api/access').then(r => r.json());
// { mode, isOwner, canRead, canWrite, loggedIn, userId?, email?, appId }
// userId + email are server-resolved when loggedIn — use userId for per-user roles
```

| Runtime | Typical result |
|---------|----------------|
| Desktop Paprwork iframe | `isOwner: true`, `mode: "owner"` — may include `userId` when Papr is signed in |
| Cloud — publisher signed in | `isOwner: true`, `mode: "owner"`, `userId` set |
| Cloud — team member signed in | `isOwner: false`, `mode: "team"`, `userId` set — **distinct per teammate** |
| Cloud — anonymous visitor | `isOwner: false`, `loggedIn: false` — no `userId` / `email` |

**Per-user roles (multi-user team apps):** Store a `roles` table keyed by Papr `userId` (from `/api/access`, not client input). At startup:

```javascript
const access = await fetch('/api/access').then(r => r.json());
const role = access.loggedIn && access.userId
  ? await lookupRole(access.userId)  // your app table: user_id → role
  : null;
```

**Role assignment UI:** Call `GET /api/members` for a dropdown of real workspace members (`userId`, `email`, `displayName`, `role`). Requires Papr sign-in — do not free-type emails that may not exist in the workspace.

```javascript
const { members } = await fetch('/api/members').then(r => r.json());
// members[].userId matches access.userId from /api/access
```

**Verified identity in jobs:** `POST /api/jobs/run` injects server env vars that override any client params:

- `PAPR_CALLER_USER_ID` — Papr user id (when caller is signed in)
- `PAPR_CALLER_EMAIL` — when email is known

Jobs should use these for authorization — never trust a user id passed in the request body.

**Verified identity in backend actions:** `POST /api/app/backend/:action` injects the same env vars when signed in (desktop + cloud). Handlers use `os.environ["PAPR_CALLER_USER_ID"]` (Python) or `process.env.PAPR_CALLER_USER_ID` (Node/TS) for ACL — ignore client `params.userId`. Optional for public/ping handlers that do not need caller context.

### Private tables + row `_acl` (shared databases on the web)

Every table is **public** by default: the published page can query it with `/api/db/*`. For data that some signed-in users must not see (notes, HR, per-person records) make the table **private**:

```
papr_db_set_table_access({ dbId, table: "notes", access: "private" })
```

- **What private means:** on apps.papr.ai the browser can't run SQL against it (non-owners get 403 `table_private`). Rows are read and written only through **backend actions**, which filter by the verified caller.
- **Row permissions:** each row has an `_acl` TEXT column (JSON, Parse-style): `{"<userId>":{"read":true,"write":true},"*":{"read":true}}`. `NULL` = public read. The switch adds the column + index via a migration; **existing rows stay NULL (public)**. Backfill them with a migration only if the user asks, e.g. `UPDATE notes SET _acl = json_object('{{papr.owner_user_id}}', json_object('read',1,'write',1)) WHERE _acl IS NULL`.
- **Handler helpers** (`papr_db`, backend/*.py):
  ```python
  from papr_db import connect, query, write, acl_read_filter, acl_write_filter, acl_for_caller
  w, a = acl_read_filter()                       # own + shared + public rows
  rows = query(con, f"SELECT * FROM notes WHERE {w}", a).rows
  w, a = acl_write_filter()                      # rows the caller may change
  write(con, f"UPDATE notes SET body=? WHERE id=? AND {w}", [body, nid, *a])
  write(con, "INSERT INTO notes(body,_acl) VALUES(?,?)", [body, acl_for_caller(share_with=[uid2])])
  ```
  Returning every row on purpose (admin report)? Add `# acl: all-rows` to the handler.
- **Checks:** `validate_app` reports an **error** for frontend SQL on a private table and for backend reads without an `_acl` filter. The switch tool and Publish both refuse until those are fixed (`code: table_private_blocked` / `private_table_violation`, with `file:line` sites). Fix the sites, or switch the table back to `public`.
- Internal tables (`_papr_*`, `turso_*`, `libsql_*`) are never readable from the page by non-owners.
- Read-only links: actions with `"effect": "write"` or `"external"` return 403. Declare `effect` on every action.

**Pick an isolation pattern when designing schema:**

| Pattern | Use when | Schema | Visitor data | Owner admin |
|---------|----------|--------|--------------|-------------|
| **Anonymous / shared funnel** | Public tools, no sign-in (e.g. lead-gen audit) | `owner_session TEXT` — UUID in `localStorage` | `WHERE owner_session = ?` | `access.isOwner` → query all rows; **hide admin tab** when `!isOwner` |
| **Multi-user (sign-in)** | Per-user private data or scoped team roles | `papr_user_id TEXT` or `create_database({ isolation: "per-user" })` | Use `access.userId` from `/api/access` or backend action — not client-supplied id | `access.isOwner` → support / all-rows view |

**Security notes for agents:**

- `owner_session` in `localStorage` is **UX isolation** — not strong security. On `public_read`, a user can run unfiltered `SELECT *` from DevTools. UUID tampering only works if they know another session id (unlikely to guess).
- For sensitive data: use **`link_read_write` / `team` publish** (sign-in required) and/or **`POST /api/app/backend/:action`** that ignores client-supplied user ids.
- **Never** show an empty admin panel to visitors — gate UI on `access.isOwner`.
- Set `owner_session` (and optionally `owner_user_id`) on INSERT in jobs and `/api/db/write` paths.

**Example — anonymous app with owner admin tab:**

```javascript
const access = await fetch('/api/access').then(r => r.json());
const sessionId = localStorage.getItem('app_session') ?? crypto.randomUUID();

async function listAudits() {
  const sql = access.isOwner
    ? 'SELECT * FROM audits ORDER BY created_at DESC'
    : 'SELECT * FROM audits WHERE owner_session = ? ORDER BY created_at DESC';
  const params = access.isOwner ? [] : [sessionId];
  return fetch('/api/db/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourceId: 'primary', sql, params }),
  }).then(r => r.json());
}

if (access.isOwner) renderAdminTab();
```

### Full working pattern

```typescript
// app.ts — reads from linked SQLite job database

interface Thread { id: number; title: string; score: number; subreddit: string; }

async function fetchThreads(): Promise<Thread[]> {
  const res = await fetch('/api/db/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sql: 'SELECT id, title, score, subreddit FROM threads ORDER BY score DESC LIMIT 100'
    })
  });
  if (!res.ok) {
    const err = await res.json() as { error: string };
    throw new Error(err.error);
  }
  const data = await res.json() as { rows: Thread[] };
  return data.rows;
}
```

### ❌ What does NOT work

```javascript
// WRONG — no such endpoint, don't try this:
fetch('/api/data/query', ...)
fetch('/query', ...)
// Node.js imports don't work in browser JS:
import Database from 'better-sqlite3'  // ❌ browser can't use Node modules
```

## How Mini-Apps Trigger Jobs

Mini-apps can trigger backend jobs directly — the same capability the agent has via `run_job`. Use this when a user clicks a button that needs to kick off real work (re-generate a draft, refresh data, process a file, etc.).

### Three layers of job environment — don't confuse them

| Layer | What it is | How it's set | When available |
|-------|-----------|-------------|----------------|
| **Job paths** | `$JOB_DIR`, `$JOB_DB` | Set automatically by Paprwork | Always, every job, automatically |
| **API keys** | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc. | User keychain → gateway env | Always, every job, automatically |
| **Job config env** | `SUBREDDIT=python`, `MODE=production` | `create_job` / `update_job` command or env | Every run of this job |
| **Runtime params** | `THREAD_ID=abc123`, `ACTION=regen` | `params` field in `/api/jobs/run` | This invocation only — not persisted |

**Job path variables (ALWAYS use these instead of hardcoded paths):**
- `$JOB_DIR` — the job's own directory (e.g. `$PAPR_HOME/Jobs/{jobId}`). Use for accessing job files: `$JOB_DIR/data/data.db`, `$JOB_DIR/code/script.py`, etc.
- `$JOB_DB` — shortcut to the job's SQLite database (`$JOB_DIR/data/data.db`)
- These are set as real env vars for command jobs (bash/python/node/swift) and injected into the prompt for agent/subagent jobs
- **NEVER hardcode absolute paths** like `/Users/john/PAPR/jobs/...` in job commands — always use `$JOB_DIR` or `$JOB_DB`

Runtime params are passed as env vars to the job process for that single run. In Python: `os.environ['THREAD_ID']`. In bash: `$THREAD_ID`.

### Available endpoints (all same-origin, no auth needed)

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET` | `/api/jobs/list` | List all jobs with id, name, type, status |
| `GET` | `/api/jobs/status/:jobId` | Poll the status of one job |
| `POST` | `/api/jobs/run` | Trigger a job (with optional runtime params) |

### Passing runtime params to a job

```typescript
// The app passes THREAD_ID to the job for this specific run
await fetch('/api/jobs/run', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    jobId: 'reddit-draft-replies',
    params: { THREAD_ID: threadId, ACTION: 'regen' }
  })
});
```

The job reads them as standard env vars:

```python
# Python job (code/main.py)
import os
thread_id = os.environ.get('THREAD_ID')
action = os.environ.get('ACTION', 'draft')  # default to 'draft'
```

```bash
# Bash job
THREAD_ID=${THREAD_ID:-}  # read runtime param
ACTION=${ACTION:-draft}
```

This solves the "I need to regen a specific thread" problem cleanly — no file bridges, no polling, no watcher jobs needed.

### Preferred pattern: SSE push via papr-job-events (no polling)

Mini-apps subscribe to job lifecycle + progress over **Server-Sent Events** at `/api/jobs/events`.
Works on **desktop gateway and cloud (`apps.papr.ai`)** — same origin, no WebSocket setup.

**1. Include the SDK** (copy into app folder OR import URL):

```typescript
import { subscribeJobEvents, runJobAndWaitForComplete } from './papr-job-events.ts';
// Cloud/desktop also works: import from '/__papr__/papr-job-events.ts'
```

**2. Subscribe once on view load — refresh UI on events (NOT on a timer):**

```typescript
const SCORER_JOB = 'your-job-id';

let unsub = subscribeJobEvents({
  jobIds: [SCORER_JOB],
  debounceMs: 300,  // coalesce db-changed bursts during job writes (gateway ~400ms coalesce)
  onDbChanged: () => void reloadFromDb(),  // preferred when job writes $APP_DB
  onStatusChanged: (data) => {
    if (data.status === 'completed' || data.status === 'failed') {
      updateStatusBadge(data);  // lifecycle only — use onDbChanged for table refresh
    }
  },
  onProgress: (data) => {
    if (data.event === 'score_count') {
      updateScoreLabel(data.payload);  // no SQL — payload from job stdout
    }
  },
});

// On view teardown:
unsub();
```

**3. Jobs emit structured progress to stdout** (Python example):

```python
import json
print("PAPR_PROGRESS " + json.dumps({
    "event": "score_count",
    "payload": {"sourceId": 5, "count": 12}
}), flush=True)
```

Gateway/cloud host converts `PAPR_PROGRESS` lines into `jobs:progress` SSE events.

**4. Trigger jobs without polling:**

```typescript
await fetch('/api/jobs/run', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ jobId: SCORER_JOB }),
});
// UI updates via subscribeJobEvents callbacks — NOT setInterval + /api/db/query
```

`validate_app` **errors** if it finds `setInterval` + `/api/db/query` polling. Fix before shipping.

**Load efficiency (run `validate_app` after edits — not only when opening the app tab):**

| Check | Severity | Rule | Fix |
|-------|----------|------|-----|
| 3+ `POST /api/db/query` inside one `loadData()` / `loadAll()` with no `/api/db/batch` in the app | warning | `mount-multi-db-query` | One `POST /api/db/batch` with up to 25 SELECTs on mount |
| `onDbChanged: () => loadData()` without `debounceMs` or in-handler debounce/AbortController | warning | `on-db-changed-no-debounce` | `subscribeJobEvents({ debounceMs: 300, onDbChanged: () => loadData() })` |
| Hidden preview sees ≥4 `/api/db/query` and 0 batch in ~2s | warning | `preview-load-efficiency` | Same as batch reads; check double `loadData()` on init |
| Polling / missing job-events import | error | `no-db-polling`, etc. | Use SDK snippet from tool output |

Server already coalesces `jobs:db-changed` (~400ms per db). **`debounceMs` on the SDK** (200–500ms) collapses UI refresh when a job writes many rows — optional but recommended for heavy `loadData()`.

### Anti-pattern: polling SQL (NEVER on cloud)

```typescript
// ❌ FORBIDDEN — caused 1B+ Turso row reads in production
setInterval(async () => {
  const rows = await fetch('/api/db/query', { ... });  // expensive on cloud
}, 2000);
```

### Fallback: poll job status only (not SQL)

Use only when SSE unavailable. Minimum 5s interval. Prefer `subscribeJobEvents`.

```typescript
async function pollJobStatus(
  jobId: string,
  timeoutMs: number
): Promise<{ status: string; error?: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5000));
    const res = await fetch(`/api/jobs/status/${jobId}`);
    const job = await res.json() as { status: string; error?: string };
    if (job.status === 'completed' || job.status === 'failed') return job;
  }
  return { status: 'timeout' };
}
```

### Wait-for-completion (short jobs only, <30s)

```typescript
const res = await fetch('/api/jobs/run', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ jobId: JOB_ID, wait: true })
});
const { status, error } = await res.json() as { status: string; error?: string };
```

### UI pattern: button with loading state

```typescript
let isRunning = false;

async function handleRegenClick(): Promise<void> {
  if (isRunning) return;
  isRunning = true;
  updateButton('⏳ Thinking...');

  try {
    await triggerRegen();
    await loadData();     // re-query linked SQLite source
    render();             // refresh UI
  } catch (err) {
    showError((err as Error).message);
  } finally {
    isRunning = false;
    updateButton('↺ Regen');
  }
}
```

### How to design jobs for mini-app triggering

When a job will be called from a button click:
1. **Make it idempotent** — running it twice on the same input should produce the same result
2. **Write output to SQLite** — app re-queries the linked source after completion
3. **Keep it fast** — aim for <30s. Long jobs should update a `status` column in SQLite so the app can show incremental progress
4. **Pass context via the job's script** — if the job needs to know _which_ item to process (e.g. a thread ID), store that in a `requests` table in the job's SQLite DB that the app can INSERT into before triggering the job

### Passing parameters to a job via SQLite

Since `/api/jobs/run` doesn't accept runtime parameters (jobs are fully configured at creation time), use the job's own SQLite database as the message channel:

```typescript
// App writes the request into the job's DB before triggering it
// Step 1: app uses /api/db-write to insert a request row (see bash pattern below)
// Step 2: app calls /api/jobs/run
// Step 3: job reads the pending request row, processes it, updates status
```

Or use `/api/bash/run` (below) to do a targeted SQL write directly.

---

## How Mini-Apps Run Bash Commands

For quick one-off backend calls — resetting a DB row, calling a CLI tool, writing a file — mini-apps can run bash commands directly. This is the same capability the agent has via the `bash` tool.

```
POST /api/bash/run
body: { command: string, timeoutMs?: number }
returns: { stdout: string, stderr: string, exitCode: number }
```

**Timeout:** defaults to 30s, capped at 120s. Use this for quick commands only.

### Example: write a request row to a job's SQLite DB

```typescript
async function writeRegenRequest(threadId: string): Promise<void> {
  const dbPath = `${process.env.HOME}/PAPR/jobs/JOB_ID/data/data.db`;
  const sql = `INSERT OR REPLACE INTO regen_requests (thread_id, status, created_at)
               VALUES ('${threadId}', 'pending', datetime('now'))`;

  const res = await fetch('/api/bash/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: `sqlite3 "${dbPath}" "${sql}"` })
  });
  const { exitCode, stderr } = await res.json() as { exitCode: number; stderr: string };
  if (exitCode !== 0) throw new Error(stderr);
}
```

### Example: full regen flow using bash + job trigger

```typescript
const JOB_ID = 'reddit-draft-replies';
const DB_PATH = `/Users/YOUR_USER/PAPR/jobs/${JOB_ID}/data/data.db`;

async function regenReply(threadId: string): Promise<void> {
  // 1. Mark thread as needing re-draft (reset status in DB)
  await fetch('/api/bash/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      command: `sqlite3 "${DB_PATH}" "UPDATE threads SET status='selected', draft=NULL WHERE id='${threadId}'"`
    })
  });

  // 2. Trigger the existing draft job
  await fetch('/api/jobs/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: JOB_ID })
  });

  // 3. Poll for completion and refresh UI
  await pollJobStatus(JOB_ID, 60_000);
  await loadData();
}
```

### Using custom keys in `/api/bash/run`

**NEW:** Mini-apps can access custom keys from Settings → API Keys using `${KEY_NAME}` syntax (same as jobs):

```typescript
// app.ts - Query Neon PostgreSQL database
async function loadUsers() {
  const res = await fetch('/api/bash/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      command: 'psql "${NEON_DB_URL}" -t -A -F, -c "SELECT id, name, email FROM users LIMIT 10"'
    })
  });
  
  const { stdout, exitCode, stderr } = await res.json();
  if (exitCode !== 0) {
    console.error('Query failed:', stderr);
    throw new Error('Database query failed');
  }
  
  // Parse CSV output (PostgreSQL with -A -F,)
  return stdout.trim().split('\n').map(line => {
    const [id, name, email] = line.split(',');
    return { id: parseInt(id), name, email };
  });
}
```

**Example: Call REST API with authentication**

```typescript
// app.ts - Fetch GitHub repos
async function getRepos() {
  const res = await fetch('/api/bash/run', {
    method: 'POST',
    body: JSON.stringify({
      command: 'curl -s -H "Authorization: token ${GITHUB_TOKEN}" https://api.github.com/user/repos'
    })
  });
  
  const { stdout, exitCode } = await res.json();
  if (exitCode !== 0) throw new Error('API call failed');
  
  return JSON.parse(stdout);
}
```

**Example: Query MySQL database**

```typescript
// app.ts - Get order count
async function getOrderCount() {
  const res = await fetch('/api/bash/run', {
    method: 'POST',
    body: JSON.stringify({
      command: 'mysql -h mydb.example.com -u admin -p"${MYSQL_PASSWORD}" -N -e "SELECT COUNT(*) FROM orders"'
    })
  });
  
  const { stdout } = await res.json();
  return parseInt(stdout.trim());
}
```

**How it works:**
1. `${KEY_NAME}` placeholders are replaced server-side (Gateway process)
2. Custom keys are loaded from Keychain via CustomKeysService
3. Keys never reach the browser (secure)
4. Output is sanitized to remove any leaked key values

**When to use this vs. jobs + SQLite:**

| Use `/api/bash/run` + custom keys | Use jobs + SQLite |
|-----------------------------------|-------------------|
| Simple read-only queries (<5s) | Complex data transformations |
| Quick API calls | Scheduled/recurring syncs |
| Data fits in stdout (~1MB) | Large datasets (>1MB) |
| Real-time data (no caching) | Multi-step workflows |

**Example: Neon DB dashboard**
```typescript
// Fetch active users in real-time
const users = await loadUsers(); // Uses /api/bash/run

// vs.

// Scheduled job syncs users every hour → SQLite
// App reads from SQLite (faster, cached)
```

### Security note

`/api/bash/run` executes commands on the user's machine with the same permissions as the Gateway process. Only use it in apps you build — never construct the command string from user-controlled input without sanitizing it.

**Custom keys:** `${KEY_NAME}` substitution is secure because:
- Keys are resolved server-side (Gateway process)
- Browser never sees actual key values
- Output is sanitized to prevent leakage
- Only same-origin requests allowed (no external access)

---

### Mini-Apps and System Integration (window.paprAPI — desktop Paprwork only)

**IMPORTANT:** Mini-apps run in sandboxed iframes. Native browser APIs like `<a download>`, `window.open()`, and `navigator.clipboard` **do not work** because they're blocked by the iframe sandbox.

Instead, use `window.paprAPI.invoke()` to call Electron system APIs. Available when the app runs **inside Paprwork desktop** — **not** on cloud URLs (`apps.papr.ai`); cloud users in a browser have no paprAPI.

#### Common System Actions

**Download/Save Files:**
```typescript
// Show save dialog, let user choose location
const result = await window.paprAPI.invoke('dialog.showSaveDialog', {
  defaultPath: 'export.csv',
  content: csvData,
  filters: [{ name: 'CSV Files', extensions: ['csv'] }]
});

if (!result.canceled) {
  console.log(`Saved to: ${result.filePath}`);
}
```

**Open External Links:**
```typescript
// Open in default browser
await window.paprAPI.invoke('shell.openExternal', 'https://github.com/user/repo');

// Open mail app
await window.paprAPI.invoke('shell.openExternal', 'mailto:user@example.com?subject=Hello&body=Message');

// Open any URL with system default app
await window.paprAPI.invoke('shell.openExternal', 'https://maps.google.com');
```

**Clipboard:**
```typescript
// Copy to clipboard
await window.paprAPI.invoke('clipboard.writeText', shareLink);

// Read from clipboard
const { text } = await window.paprAPI.invoke('clipboard.readText');
console.log('Clipboard contains:', text);
```

**Notifications:** use `papr.notify`. Declare each kind once in `metadata.json`
(ids are lowercase dotted, e.g. `export.done`; `app.*`, `mention.*`, `chat.*`, `job.*`, `billing.*` are reserved):
```json
"notifications": { "kinds": [
  { "id": "export.done", "label": "An export finished", "level": "fyi" },
  { "id": "comment.mention", "label": "Someone mentioned you", "level": "priority" }
] }
```
```typescript
import { papr } from '/__papr__/papr-sdk.ts';
// To yourself
await papr.notify({ kind: 'export.done', title: 'Export complete' });
// Mention a teammate (same org): reaches their Focus, bell and desktop under their own settings
const people = await papr.people();             // [{ userId, name, email, me }]
await papr.notify({ kind: 'comment.mention', to: [person.userId], key: comment.id,
  title: `${me.name} mentioned you on ${deal.name}` });
```
Add `<papr-notifications></papr-notifications>` to the header for a bell on the published app.
Action items with buttons: see papr-api-reference → Notifications. Users can turn each kind off in Settings.
`notification.show` is legacy (no kinds, one switch for the whole app); validate_app warns on it.

**From a job or backend action** (alerts, "run finished", a check that failed): `papr_notify`, same kinds,
keys and levels, sent as the job's app (from its `appIds`) or the action's app. Desktop runs only.
Never post to the mentions endpoint or call the OS notification API from a script.
```python
from papr_notify import notify, resolve, people
# A condition: same key updates in place (never pings twice); resolve(key) clears it when fixed
notify("ops.incident", "SEV2: Cloud Run OOM", key=f"policy:{policy_id}", needs_action=True,
       body="Known cause: memory #708, not released", to=[p["userId"] for p in people()])
resolve(f"policy:{policy_id}")
```

**Show Files in Finder/Explorer:**
```typescript
// Reveal file in Finder (macOS) or Explorer (Windows)
await window.paprAPI.invoke('shell.showItemInFolder', '/Users/john/Downloads/report.pdf');
```

**Delete Files (Move to Trash):**
```typescript
// Move file to trash (safe, reversible)
await window.paprAPI.invoke('shell.trashItem', '/path/to/file.txt');
```

#### Complete Example: Export Button with Notification

```typescript
// app.ts
async function handleExport() {
  try {
    // Generate CSV
    const csv = users.map(u => `${u.id},${u.name},${u.email}`).join('\n');
    const content = 'ID,Name,Email\n' + csv;
    
    // Show save dialog
    const result = await window.paprAPI.invoke('dialog.showSaveDialog', {
      defaultPath: 'users.csv',
      content: content,
      filters: [{ name: 'CSV Files', extensions: ['csv'] }]
    });
    
    if (!result.canceled) {
      // Success notice (kind 'export.done' declared in metadata.json)
      await papr.notify({ kind: 'export.done', title: `Saved ${users.length} users` });
      
      // Optionally reveal in Finder
      await window.paprAPI.invoke('shell.showItemInFolder', result.filePath);
    }
  } catch (error) {
    // Failures the user is looking at belong in the UI, not a notification
    showError(`Export failed: ${error.message}`);
  }
}
```

#### Available Electron APIs

All mini-apps have access to these APIs via `window.paprAPI.invoke(method, ...args)`:

**shell module:**
- `shell.openExternal(url)` - Open URL in default app (browser, mail, etc.)
- `shell.showItemInFolder(path)` - Show file in Finder/Explorer
- `shell.trashItem(path)` - Move file to trash

**dialog module:**
- `dialog.showSaveDialog(options)` - Show save file dialog
  - Options: `{ defaultPath, content, filters }`
  - Returns: `{ filePath, canceled }`
- `dialog.showOpenDialog(options)` - Show open file dialog
  - Options: `{ filters, properties: ['openFile', 'openDirectory', 'multiSelections'] }`
  - Returns: `{ filePaths, canceled }`
- `dialog.showMessageBox(options)` - Show alert/confirm dialog
  - Options: `{ message, type: 'info'|'warning'|'error', buttons: ['OK', 'Cancel'] }`
  - Returns: `{ response: 0|1 }` (button index)

**clipboard module:**
- `clipboard.writeText(text)` - Copy text to clipboard
- `clipboard.readText()` - Read text from clipboard (returns `{ text }`)

**Notifications:** `papr.notify({ kind, title, to?, key?, needsAction?, actions? })` from `/__papr__/papr-sdk.ts`
(see Notifications above). `notification.show` is legacy: don't use it in new apps.

**app module:**
- `app.getPath(name)` - Get standard paths
  - Valid names: `'downloads'`, `'documents'`, `'desktop'`, `'home'`
  - Returns: `{ path: '/Users/john/Downloads' }`

**chat module (mini-apps only):**
- `chat.open(options?)` - Open a new chat tab from a dashboard / mini-app
  - Options: `{ message?: string; model?: string; provider?: string }` — all optional
  - `message` pre-fills the **composer draft** (user can edit before sending)
  - `model` should be a real model id from the app model picker (e.g. `gpt-5.2`, `claude-sonnet-4-6`)
  - Example — “Ask agent” on a card: `await window.paprAPI.invoke('chat.open', { message: 'Help with: ' + cardSummary })`
- **Do not use** `paprwork://…` links, `window.paprwork`, or raw `window.electronAPI` inside mini-app code — only `window.paprAPI.invoke(...)` is injected in the iframe.

#### Why Native Browser APIs Don't Work

Mini-apps run in sandboxed iframes for security. These browser APIs are blocked:

❌ **Doesn't work:**
```typescript
// Blocked by iframe sandbox
const link = document.createElement('a');
link.href = dataUrl;
link.download = 'file.csv';
link.click(); // Won't download!

// Opens in iframe, not system browser
window.open('https://github.com'); // Wrong!

// Restricted in iframe
navigator.clipboard.writeText('text'); // Permission denied!
```

✅ **Use window.paprAPI instead:**
```typescript
// Works! Opens in system browser
await window.paprAPI.invoke('shell.openExternal', 'https://github.com');

// Works! Shows native save dialog
await window.paprAPI.invoke('dialog.showSaveDialog', {
  defaultPath: 'file.csv',
  content: csvData
});

// Works! Copies to system clipboard
await window.paprAPI.invoke('clipboard.writeText', 'text');
```

#### Error Handling

```typescript
try {
  const result = await window.paprAPI.invoke('shell.openExternal', url);
  console.log('Opened successfully:', result);
} catch (error) {
  // API call failed (invalid URL, permission denied, etc.)
  console.error('Failed to open URL:', error.message);
  
  // Show user-friendly error
  await window.paprAPI.invoke('dialog.showMessageBox', {
    type: 'error',
    message: 'Failed to open link',
    detail: error.message
  });
}
```

---

## V2 Storage Layout

```
$PAPR_HOME/apps/{appId}/
  index.html            # Entry point (no inline JS)
  style.css             # Liquid Glass styles
  app.ts                # Main entry (TypeScript — auto-transpiled)
  types.ts              # Shared interfaces
  components/           # One component per file (<150 lines each)
  utils/                # Helpers, formatters, API calls
  data-sources.json     # Created by link_app_data_source

$PAPR_HOME/Jobs/{jobId}/
  job.json              # Job configuration
  code/                 # Scripts (main.py, main.js, etc.)
  logs/                 # Execution logs
  data/                 # Output files
  data.db               # SQLite database (per job)
  migrations/           # Schema migrations
```

## Job Types

- `shell` / `bash` — Simple shell commands (use for curl, git, quick one-liners)
- `python` — Python scripts (auto-creates venv, auto-installs requirements) ← **USE THIS for scripts**
- `node` — Node.js scripts (auto-installs from package.json)
- `swift` — Swift scripts
- `agent` — AI agent with tool access (autonomous multi-step reasoning)
- `subagent` — Delegated to a sub-agent profile

**When to use each:**

| Use Case | Job Type | Example |
|----------|----------|---------|
| Python script with logic | `python` | Data processing, API calls, ML |
| Simple API call | `bash` | `curl https://api.com/data` |
| Git operations | `bash` | `git clone`, `git pull` |
| Node.js script | `node` | TypeScript apps, npm scripts |
| Multi-step AI task | `agent` | Research, code review |

**IMPORTANT: For Python scripts with API keys:**
- Type: `python` (NOT `bash`)
- Command: `python3 code/main.py` with `requiredKeys: ["KEY_NAME"]`.
- The script uses argparse to receive the key

### Python Job: Auto Venv + Requirements

Python jobs automatically get a virtual environment and package installation:

```javascript
create_job({
  name: "Reddit Selector",
  type: "python",
  requirements: ["sqlite-utils", "requests"],
  command: "python3 code/selector.py"
})
```

What happens automatically:
1. Creates `.venv` in the job directory (reused on subsequent runs)
2. Writes `requirements.txt` and runs `pip install` (only when requirements change)
3. Wraps the command to use venv Python: `python3` → `.venv/bin/python3`

**API keys are passed as CLI arguments (secure):**

```python
# ✅ CORRECT: Keys passed as CLI arguments in the COMMAND field
# Job command:
create_job({
  command: "python3 code/main.py --github-token ${GITHUB_TOKEN}"
  //                              ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ Substitution happens HERE
})

# code/main.py - Script receives substituted values as CLI args:
import argparse

parser = argparse.ArgumentParser()
parser.add_argument('--github-token', required=True)
args = parser.parse_args()

# Use the keys - they're already substituted with real values!
headers = {"Authorization": f"Bearer {args.github_token}"}  # ✅ Has actual key value
```

**❌ CRITICAL ANTI-PATTERN: Do NOT put ${KEY} in Python source code!**

```python
# ❌ WRONG - Don't write ${KEY_NAME} in the Python file itself!
# code/main.py
token = "${GITHUB_TOKEN}"  # This is LITERAL TEXT, not substituted!

# When the script runs, token will be the STRING "${GITHUB_TOKEN}", not the actual key!
# This is the most common mistake agents make.
```

**Why this doesn't work:**
- `${KEY_NAME}` substitution ONLY happens in bash command strings
- It does NOT work inside Python/Node source files
- The Python file would see literal text `"${GITHUB_TOKEN}"`
- Bash substitution happens at spawn time, not when writing files

**The correct mental model:**

1. **Write Python file with argparse** (no keys in source):
   ```python
   parser.add_argument('--github-token', required=True)
   args = parser.parse_args()
   token = args.github_token  # ← Will receive actual value
   ```

2. **Create job with ${KEY} in command** (substitution happens here):
   ```javascript
   command: "python3 code/main.py --github-token ${GITHUB_TOKEN}"
   ```

3. **At spawn time**, bash substitutes:
   ```bash
   python3 code/main.py --github-token ghp_abc123...  # ← Real value injected
   ```

**❌ ALSO INCORRECT: Do NOT use os.environ for API keys**
```python
# ❌ This won't work - custom keys are NOT in environment
import os
key = os.getenv('GITHUB_TOKEN')  # Returns None!
```

**Why CLI args?**
- ✅ More secure (keys not in job environment, can't be leaked to files)
- ✅ Explicit (clear which keys each job uses)
- ✅ Cloud-ready (matches AWS/GCP/Kubernetes patterns)
- ✅ Keys substituted at runtime: `${GITHUB_TOKEN}` → actual value

**Environment keys (inherited from gateway):**
- `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY` (from Settings or `.env.local`)
- These CAN be used via `os.environ` (but CLI args are still preferred)

**OAuth vs API key for jobs:**
- **Agent jobs** — Paprwork routes automatically. OAuth (ChatGPT/Claude subscription) → pi-ai. API key → AI SDK. No setup needed.
- **Python/Node jobs and backend actions that call models** — only for the reasons listed in "Calling models: sub-agent job first", and always through `papr_llm` (handles sign-in tokens + caching).

### Calling models: sub-agent job first

**Default: any model call goes in a `subagent` job.** It gets sign-in/API-key routing, OAuth → API key fallback, prompt caching, context trimming, retries, delivery and recipes without code. A sub-agent profile controls how much of Pen it carries (`runtime`):

| Need | Profile |
|---|---|
| Uses Papr tools (DBs, files, browser, memory) | default runtime + `allowedToolIds` |
| Focused writer / classifier / scorer, no Papr know-how | `runtime: { systemPromptMode: "replace" }` + own `systemPrompt` |
| Neutral model, must not see user memory or Papr (evals, "does X get recommended" checks) | `runtime: { systemPromptMode: "replace", memoryContext: false, wikiContext: false, tools: false }` |
| Pure model call, cheapest context | the neutral profile above; `nativeWebSearch: false` too unless it needs web search |

`promptCaching` and `contextTrimming` stay **on** (default). Turn one off only for a stated reason (every call has a unique prefix; the agent must see every byte of every tool result).

```javascript
create_sub_agent({
  id: "neutral-buyer",
  name: "Neutral buyer",
  systemPrompt: "You are a helpful assistant. Answer the user's question directly.",
  provider: "openai", model: "gpt-5-6-sol",
  runtime: { systemPromptMode: "replace", memoryContext: false, wikiContext: false, tools: false },
})
create_job({ name: "Ask buyer questions", type: "subagent", subAgentId: "neutral-buyer", appIds: [appId] })
```

Sub-agent jobs are not fire-and-forget: the app sees progress and results through `subscribeJobEvents` (`onStatusChanged`, `onDbChanged` when the job writes rows). Web search works on every provider (`nativeWebSearch`, on by default). A neutral profile sends the same short request every time. So "fast answer", "web search" or "fixed request" are not reasons to leave the sub-agent path.

**The one reason to call a model from Python/Node:** the call is a step inside script code that is already running — a data loop over rows, a pandas/scraping pipeline, a backend action that post-processes its own result. Use **`papr_llm`** (bundled in every job and backend action):

```python
from papr_llm import complete, complete_json

r = complete(
    prompt=f"Score this lead: {row_json}",       # per-call data LAST
    system="You score B2B leads 1-5. Rubric: ...", # fixed → cached
    context=reference_doc,                         # fixed → cached
    provider="anthropic",                          # or "openai"; default: the user's default model
    cache_ttl="1h",                                # when reused less often than every 5 min
    web_search=False,
)
print(r.text, r.usage, r.cost_usd)   # usage.cache_read_input_tokens > 0 on repeats
scores = complete_json("Return [{id, score}] for: ...", provider="openai")
```

**Real 3D or layered MP4, not footage:** For explicit 3D use `papr_animation.studio.generate(renderer="solid", ...)` with NumPy and Pillow. See `LOCAL_ANIMATION.md` for private review, strict schema and separately approved Platform features. For legacy layered motion: when the user explicitly wants Astra code animation, see `LOCAL_ANIMATION.md`. Use the bundled `papr_animation` SDK in a local-only job (Pillow + FFmpeg). Confirm the quote and directions, render one test, review the decoded frames, keep the test private. The SDK's dedicated `papr_llm.astra_program` path requires ChatGPT sign-in; never substitute the normal fallback path.

`papr_llm` is a thin client for the gateway (`POST /api/llm/complete`): the call runs on the same credentials, sign-in handling, fallbacks (rate limit → API key / Papr proxy; refused credential → next provider), caching and cost tracking as chat. The model credential never enters the job, so don't list `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` in `requiredKeys` just for `papr_llm`. Other keys the script uses (Stripe, Apollo, a scraper API…) still go in `requiredKeys` as usual. No `requirements` needed. Never hand-write `anthropic.Anthropic(...)` / `api.openai.com` calls.

**Pipeline pattern:** Python (data fetch) → sub-agent job (model) → Python (format output)

### Agent Jobs: When to Use Model Override vs. Subagent

**Two ways to specify a model for agent jobs:**

1. **Direct model override** (`type: "agent"` with `provider`/`model`)
2. **Subagent with custom profile** (`type: "subagent"` with `subAgentId`)

**Use direct model override when:**
- ✅ Same behavior as main agent, just need more power/context
- ✅ One-off task (don't need reusable profile)
- ✅ Quick model swap for testing (A/B test different models)
- ✅ No custom system prompt or tool restrictions needed

**Example: Weekly briefing with more context**
```javascript
// Just need GPT-5.4's 272K context (vs gpt-5.2's 120K)
create_job({
  name: "Weekly Prep Briefing",
  type: "agent",  // ← Same main agent behavior
  provider: "openai",
  model: "gpt-5.4",  // ← Just need bigger context window
  command: "Search memory for ICP decisions, product focus, and Techstars tasks from past week",
  schedule: { enabled: true, cron: "0 7 * * 1" },  // Every Monday at 7am
})
```

**Use subagent when:**
- ✅ Specialized role/behavior (custom system prompt)
- ✅ Restricted tool access (security/safety)
- ✅ Reusable profile (multiple jobs use same agent)
- ✅ Distinct identity matters (e.g., "Code Reviewer" vs. "Content Writer")

**Example: Code review specialist**
```javascript
// Create reusable code review agent with custom prompt + restricted tools
create_sub_agent({
  id: "code-reviewer",
  name: "Code Review Specialist",
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  systemPrompt: `You are a senior code reviewer. Focus on:
- Security vulnerabilities
- Performance bottlenecks
- Code style consistency
- Test coverage gaps
NEVER suggest adding comments unless code is truly unclear.`,
  allowedToolIds: ["read_file", "list_files", "grep"]  // No bash execution!
})

// Use in multiple contexts
create_job({
  name: "PR Review Bot",
  type: "subagent",
  subAgentId: "code-reviewer",
  command: "Review files changed in latest PR",
})

create_job({
  name: "Weekly Security Audit",
  type: "subagent",
  subAgentId: "code-reviewer",  // ← Same agent, different task
  schedule: { enabled: true, cron: "0 9 * * 1" },
})
```

**Quick decision tree:**

```
Need different model/provider?
├─ YES → Need custom behavior/tools/prompt?
│        ├─ YES → Use subagent (2 steps: create_sub_agent + create_job)
│        └─ NO  → Use direct override (1 step: create_job with model)
└─ NO  → Use plain agent job (type: "agent", no model specified)
```

**Priority order (when both are specified):**
1. Subagent profile (highest priority) — if job is `type: "subagent"`
2. Job record `provider`/`model` — if specified in `create_job`
3. Default (`openai/gpt-5.2`) — fallback

### Calling Agent Jobs from Python Scripts

**Yes!** Python jobs can call agent jobs mid-script:

> **Desktop only.** `/api/jobs/run` needs Papr Work open; cloud runs answer 501. For a model call inside a script use `papr_llm` (works in the cloud). For job → job, prefer `dependsOn` + `autoTrigger`.

```python
import json, os, requests

GATEWAY = os.environ["PAPR_GATEWAY_URL"]  # set for every job run — never hard-code localhost

# Fetch data
posts = fetch_reddit_posts()

# Call agent job for each post (gets OAuth/API key routing)
for post in posts:
    response = requests.post(f'{GATEWAY}/api/jobs/run', json={
        'jobId': 'review-post-agent',
        'wait': True,  # Wait for result
        'params': {'POST_CONTENT': post['content']}
    })
    
    result = response.json()
    if result['status'] == 'completed':
        reviewed = json.loads(result['lastOutput'])
        post['reviewed'] = reviewed['content']

# Continue with LLM results
save_to_database(posts)
```

**When to use:**
- LLM calls in middle of processing
- Processing items in a loop
- Single atomic job clearer than pipeline
- **Bash/Python jobs** calling OpenAI/Anthropic — Require a **Platform API key**. OAuth tokens won't work (they use a different backend). If user only has OAuth, tell them to add a Platform key in Settings for script use.

**Runtime params** (job-specific config like `THREAD_ID`, `ACTION`):
- These ARE available via `os.environ` - use them freely!

---

## Phase 0: Create Plan (REQUIRED for Mini-Apps)

**CRITICAL: Always create a plan BEFORE building mini-apps.**

Use `create_plan` to show the user your approach and track progress:

```javascript
create_plan({
  title: "Build Funnel Dashboard Mini-App",
  steps: [
    { id: "check", title: "Check existing apps for similar functionality", status: "pending" },
    { id: "design", title: "Load design system & design UI", status: "pending" },
    { id: "prototype", title: "Create mockup with placeholder data", status: "pending" },
    { id: "validate", title: "Validate data source schema", status: "pending" },
    { id: "implement", title: "Build real app with live data", status: "pending" },
    { id: "test", title: "Test all UX states (loading/empty/error/success)", status: "pending" }
  ]
})
```

Update the plan as you progress:

```javascript
update_plan({ stepId: "check", status: "completed" })
update_plan({ stepId: "design", status: "in_progress" })
```

---

## Phase 1: Check Existing Apps (REQUIRED)

**CRITICAL: Always call `list_apps` BEFORE creating a new app.**

Check if a similar app already exists that you can update instead:

```javascript
// 1. List all existing apps
list_apps()

// Returns:
{
  apps: [
    { id: "abc-123", title: "Sales Dashboard", description: "Track sales metrics" },
    { id: "def-456", title: "User Analytics", description: "User behavior tracking" }
  ],
  count: 2
}

// 2. If similar app exists, UPDATE it instead of creating new one
edit_file({
  path: "$PAPR_HOME/apps/abc-123/app.js",
  oldString: "const metrics = [...old data...]",
  newString: "const metrics = [...new data...]"
})

// 3. Only create NEW app if no similar functionality exists
create_app({ ... })
```

**Why this matters:**
- Prevents duplicate apps with similar functionality
- Preserves user's existing apps and data sources
- Faster than building from scratch
- Better UX (user sees updates, not new apps)

---

## Phase 2: UI-First Development

### Mock the UI (5-10 minutes)

Create a placeholder UI to align with the user on layout, data, and actions:

```javascript
create_app({
  title: "Funnel Dashboard",
  description: "Track visitor-to-login conversion",
  files: {
    "index.html": "<!-- mockup with placeholder data -->",
    "style.css": "/* Liquid Glass styling */",
    "app.js": "// Mock data for alignment"
  }
})
```

Start with hard-coded placeholder data:

```javascript
// app.js — mock data for user alignment
const mockMetrics = [
  { label: 'Pre-login Visitors', value: 1234, change: 5.2 },
  { label: 'Logins', value: 456, change: -2.1 },
  { label: 'Conversion Rate', value: '37%', change: 1.2 }
];
```

Show the user and ask: "Does this match what you're looking for? What else should be displayed?"

### Required UX States

When creating mini-apps with \`create_app\`:
1. **FIRST: Load design system** → \`read_skill({ skillId: "preloaded-paprwork-design-system" })\`
2. **THEN: Design the UI** following Liquid Glass principles
3. **FINALLY: Create the app** with \`create_app\`

Critical design rules:
- One primary action per screen
- Progressive disclosure for complexity
- Glass aesthetic with backdrop blur
- 44px minimum button height`;

Every app must handle these four states:
- **Loading** — Skeleton or spinner while data loads
- **Empty** — Helpful message when no data yet ("Run the sync job to populate data")
- **Error** — Clear error message with retry action
- **Success** — Real data displayed

### App Structure Guidelines — MANDATORY

Mini-apps use **TypeScript** + **esbuild bundling**. The build pipeline resolves all imports (TS + CSS) exactly like an IDE — missing files and syntax errors are caught at build time, not at runtime.

#### Required File Structure

```
$PAPR_HOME/apps/{appId}/
  index.html          # Entry point — references dist/app.js + dist/app.css
  base.css            # Design tokens (Liquid Glass — auto-provided)
  app.ts              # Main entry — imports base.css + components
  components/
    header.ts         # Component logic
    header.css        # Component styles (imported by header.ts)
    metricCard.ts     # Reusable metric card
    metricCard.css    # Card styles (imported by metricCard.ts)
    chart.ts          # Chart component
    chart.css         # Chart styles
  utils/
    api.ts            # Data fetching helpers
    formatters.ts     # Number/date formatting
  types.ts            # Shared interfaces and type definitions
  dist/               # Build output (auto-generated, never edit manually)
    app.js            # Bundled JavaScript
    app.css           # Bundled CSS (all imported CSS merged)
```

#### Rules

1. **TypeScript required** — use `.ts` files, not `.js`. esbuild bundles them.
2. **Max 100 lines per code file** — applies to `.html`, `.css`, `.js`, `.ts`, `.tsx`, `.jsx`. Split UI logic into smaller components. **Does NOT apply to `.md`, `.json`, `.txt`** — long report text belongs in `content/reports/{slug}.md` (any length). **Discover reports:** `list_app_files({ appId })` → `reportFiles` or paths under `content/reports/`. **Read/edit:** `read_app_file({ appId, filename: "content/reports/..." })`. **UI loads:** `fetch('./content/reports/...')` in a thin viewer. Charts/graphs stay in TS components. **Do NOT** split one report into 20–40 tiny TS files.
3. **CSS imports** — every component MUST `import './component.css'` for its styles. esbuild bundles all CSS into `dist/app.css`. If a CSS file is missing, the build fails with a clear error.
4. **ES modules** — use `import`/`export` between files. The bundler resolves the import graph.
5. **No inline JavaScript** — keep `<script>` content in `.ts` files, not inside HTML.
6. **One component per file** — each UI section (header, card, chart, list, form) is its own `.ts` + `.css` pair.
7. **Shared types** — define interfaces in `types.ts` and import them.
8. **Utility separation** — formatters, API calls, and helpers go in `utils/`.
9. **Never edit dist/** — build output is auto-generated on every file save.

#### Example: index.html

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>My Dashboard</title>
  <link rel="stylesheet" href="dist/app.css">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="dist/app.js"></script>
</body>
</html>
```

#### Example: app.ts (entry point)

```typescript
import './base.css';
import { renderHeader } from './components/header.ts';
import { renderMetrics } from './components/metricCard.ts';
import { fetchMetrics } from './utils/api.ts';
import type { AppState } from './types.ts';

async function init(): Promise<void> {
  const app = document.getElementById('app');
  if (!app) return;

  const state: AppState = { loading: true, data: null, error: null };
  renderHeader(app, 'Sales Dashboard');

  try {
    state.data = await fetchMetrics();
    state.loading = false;
    renderMetrics(app, state.data);
  } catch (err) {
    state.error = (err as Error).message;
    state.loading = false;
    app.innerHTML += `<p class="error">${state.error}</p>`;
  }
}

init();
```

#### Example: components/metricCard.ts

```typescript
import './metricCard.css';
import type { Metric } from '../types.ts';

export function renderMetrics(container: HTMLElement, metrics: Metric[]): void {
  const grid = document.createElement('div');
  grid.className = 'metrics-grid';

  for (const metric of metrics) {
    const card = document.createElement('div');
    card.className = 'glass-card metric-card';
    card.innerHTML = `
      <span class="metric-label">${metric.label}</span>
      <span class="metric-value">${metric.value}</span>
    `;
    grid.appendChild(card);
  }

  container.appendChild(grid);
}
```

#### Example: components/metricCard.css

```css
.metrics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--space-4);
}

.metric-card {
  text-align: center;
  padding: var(--space-6);
}

.metric-label {
  font-size: var(--text-sm);
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.metric-value {
  display: block;
  font-size: var(--text-2xl);
  font-weight: 800;
  color: var(--text);
}
```

#### Using `create_app` with Modular Files

```javascript
create_app({
  title: "Sales Dashboard",
  description: "Track sales metrics and conversion",
  files: [
    { filename: "index.html", content: "..." },
    { filename: "base.css", content: "..." },
    { filename: "app.ts", content: "..." },
    { filename: "types.ts", content: "..." },
    { filename: "components/header.ts", content: "..." },
    { filename: "components/header.css", content: "..." },
    { filename: "components/metricCard.ts", content: "..." },
    { filename: "components/metricCard.css", content: "..." },
    { filename: "utils/api.ts", content: "..." },
    { filename: "utils/formatters.ts", content: "..." }
  ]
})
```

- Use Liquid Glass design tokens (see Liquid Glass Design skill)
- Test with `webview_launch_app` + `page_wait_for({ target: 'mini_app', time: 2 })` or `webview_snapshot`

#### App Logo / Icon — Shown in Tabs, Favorites, and Bundles

Every mini-app **MUST** have an icon. It appears in the tab bar, sidebar favorites, artifact cards, and is automatically included in bundle manifests when exported. There are two ways to set it:

**Option A — `icon` parameter (recommended):** Pass an inline SVG string directly to `create_app`:

```javascript
create_app({
  title: "Sales Dashboard",
  icon: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
  // ... rest of params
})
```

**Do not use emoji** for icons or anywhere in mini-app UI — `validate_app` errors on the `no-emojis` rule. Use SVG or a PNG `data:image/...;base64,...` URI instead.

**Option B — favicon in `index.html` (auto-extracted):** Add a `<link rel="icon">` with a data URI SVG in the `<head>` of `index.html`. The app service auto-extracts it as the icon — no `icon` param needed:

```html
<head>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' width='14' height='14'%3E%3Cpath d='M12 2L2 7l10 5 10-5-10-5z' stroke='currentColor' stroke-width='1.5'/%3E%3C/svg%3E">
</head>
```

**Priority order:** explicit `icon` param > `<link rel="icon">` in HTML > `logo.svg` / `icon.svg` / `favicon.svg` file in app directory.

##### Icon Design Guidelines

**SVG Rules:**
- **Size:** `width="14" height="14"` with `viewBox="0 0 24 24"` — the 24×24 viewBox gives you a comfortable design grid, while 14px rendering keeps it crisp at tab/sidebar scale
- **Stroke style:** `stroke="currentColor"` with `stroke-width="1.5"` or `"2"` — adapts to dark/light themes automatically
- **Fill:** Use `fill="none"` for outlined icons (preferred) or `fill="currentColor"` for solid icons — never use hardcoded colors
- **Line caps:** `stroke-linecap="round" stroke-linejoin="round"` for a polished look
- **Keep it simple:** 1-3 recognizable shapes. The icon renders at 14px — fine details disappear

**Design Approach — Think Lucide/Feather:**
Design icons in the same spirit as [Lucide](https://lucide.dev) icons: clean, minimal, stroke-based, universally readable. Pick 1-2 distinctive shapes that communicate the app's purpose at a glance.

##### Icon Examples by App Type

**Expense Tracker** (receipt/dollar):
```
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M12 11h4"/><path d="M12 15h4"/><path d="M8 11h.01"/><path d="M8 15h.01"/></svg>
```

**Hello World / Getting Started** (waving hand):
```
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M7 11v-1a4 4 0 0 1 4-4h0a4 4 0 0 1 4 4v5"/><path d="M11 7V4a2 2 0 1 1 4 0v3"/><path d="M7 11a2 2 0 0 0-4 0v4a8 8 0 0 0 16 0v-2a2 2 0 1 0-4 0"/><path d="M7 11V8a2 2 0 1 0-4 0v3"/></svg>
```

**Dashboard / Analytics** (bar chart):
```
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
```

**Task Manager / Todo** (check-square):
```
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
```

**Calendar / Schedule** (calendar):
```
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="4" rx="2"/><line x1="16" x2="16" y1="2" y2="6"/><line x1="8" x2="8" y1="2" y2="6"/><line x1="3" x2="21" y1="10" y2="10"/></svg>
```

**Notes / Writing** (pen-line):
```
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838.838-2.872a2 2 0 0 1 .506-.855z"/></svg>
```

**Weather** (cloud-sun):
```
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="M20 12h2"/><path d="m19.07 4.93-1.41 1.41"/><path d="M15.947 12.65a4 4 0 0 0-5.925-4.128"/><path d="M13 22H7a5 5 0 1 1 4.9-6H13a3 3 0 0 1 0 6Z"/></svg>
```

**Fitness / Health** (heart-pulse):
```
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M19.5 12.572 12 20l-7.5-7.428A5 5 0 1 1 12 6.006a5 5 0 1 1 7.5 6.572"/><path d="M5 12h2l2-3 3 6 2-3h2"/></svg>
```

The icon shows in: tab bar, sidebar favorites, artifact card preview, and bundle manifests (auto-included on export). **Never use emoji** anywhere in mini-app UI — `validate_app` enforces the `no-emojis` rule.

---

## Phase 2: Validate Upstream Data

### Test Before Building (Critical)

Before writing any job code, probe the actual data:

```bash
# Example: Test Amplitude API
curl -u "${AMPLITUDE_API_KEY}:${AMPLITUDE_SECRET_KEY}" \
  "https://amplitude.com/api/2/export?start=20260207T00&end=20260207T01" | \
  jq '.data[0:3]'
```

Show the user what you found:

```
I tested the Amplitude API and found these fields:
- event_type: "page_view", "login", "signup"
- location: "/" or "/docs"
- user_id: "abc123..."

Based on this, I can build a job that tracks prelogin visitors and computes conversion rates.
Does this match what you expected?
```

Wait for confirmation before proceeding. See `API_KEY_TESTING_PROTOCOL.md` for the full test-first workflow.

---

## Phase 3: Define Contracts

### Job Write Model (what the job produces)

```sql
-- Define stable table names and keys before implementation
CREATE TABLE funnel_runs (
  date TEXT PRIMARY KEY,  -- one run per day: the date is the id
  prelogin_visitors INTEGER,
  logins INTEGER,
  conversion_rate REAL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE INDEX idx_funnel_date ON funnel_runs(date);
```

### App Read Model (what the UI queries)

| Widget | Query | Index Needed |
|--------|-------|-------------|
| Today's metrics | `SELECT * FROM funnel_runs WHERE date = date('now')` | `idx_funnel_date` |
| 7-day trend | `SELECT * FROM funnel_runs ORDER BY date DESC LIMIT 7` | `idx_funnel_date` |

### Contract Checklist

- [ ] Table names and columns defined before coding
- [ ] Indexes match app query patterns
- [ ] Retention policy declared (`retentionDays` in job config)
- [ ] Schema migrations use `schema_migrations` table for versioning
- [ ] Write model and read model are explicitly documented
- [ ] Fallback behavior defined for empty/missing data

---

## Phase 4: Implement Jobs

### Create and Test

```javascript
// Create the job
create_job({
  name: "Amplitude Sync",
  type: "python",
  command: "python code/main.py",
  retries: { maxAttempts: 3, backoffMs: 5000 },
  schedule: "0 */6 * * *",   // Every 6 hours
  retentionDays: 90
})

// Run a small verification
run_job({ jobId: "amplitude-sync" })

// Inspect output
read_job_logs({ jobId: "amplitude-sync", runId: "latest" })
```

### Choosing: Script Job vs Sub-agent Job

- **No model involved** → `python`/`node`/`bash` script job (ETL, API calls with known shapes, DB work).
- **Any model call** → `subagent` job (see "Calling models: sub-agent job first"). Shape it with `runtime`: replace the system prompt for a focused role, turn memory/wiki/tools off for a neutral or cheap call.
- **Model call inside a script** → only when it is a step inside script code that is already running, via `papr_llm`.

Agent jobs get automatic environment injection:
```
=== JOB ENVIRONMENT ===
JOB_DIR="/Users/.../PAPR/jobs/{id}"
JOB_DB="/Users/.../PAPR/jobs/{id}/data/data.db"
DEP_SCRAPER_DIR="/Users/.../PAPR/jobs/{dep-id}"
DEP_SCRAPER_DB="/Users/.../PAPR/jobs/{dep-id}/data/data.db"
=======================
```

#### Decision Quick-Check

```
Does the job call a model?
  NO  → script job
  YES → Is the call a step inside script code that is already running
        (row loop, pandas/scraping pipeline, backend action post-processing)?
    NO  → subagent job (replace prompt / turn off memory, wiki, tools as needed)
    YES → papr_llm inside that script
```

### Job Dependencies (DAG Pipelines)

**`dependsOn` alone does not auto-run the next job.** To start job B automatically when job A reaches a terminal status, B’s dependency entry must include **`autoTrigger: true`**. That is true for **every** link in the chain (python → subagent, subagent → subagent, etc.). Without it, `dependsOn` only enforces **order** when B is started manually, by schedule, or because a later job pulled the dependency chain via `run_job`.

When updating dependencies with `update_job`, re-send the full `dependsOn` array including `autoTrigger: true` for each link that should keep auto-chaining — otherwise auto-start is dropped.

```javascript
// Job A: Collect data (script)
create_job({ name: "Data Collector", type: "python", ... }) // note returned job id

// Job B: Analyze (agent) — starts automatically when A completes
create_job({
  name: "Data Analyzer",
  type: "agent",
  dependsOn: [{ jobId: "<data-collector-job-id>", onStatus: "completed", autoTrigger: true }],
  ...
})

// Job C: Report (agent) — starts automatically when B completes
create_job({
  name: "Daily Report",
  type: "agent",
  dependsOn: [{ jobId: "data-analyzer-id", onStatus: "completed", autoTrigger: true }],
  deliver: { channel: "chat", targetId: "main" }
})
```

### Delivery

Jobs can deliver results to chat:

```javascript
create_job({
  ...
  deliver: { channel: "chat", targetId: "main" }
})
```

---

## Phase 5: Wire App to Data

### Link Data Source

```javascript
link_app_data_source({
  appId: "funnel-dashboard",
  jobId: "amplitude-sync",
  alias: "funnel",          // Human-readable name
  tables: ["funnel_runs"]   // Optional but recommended
})
```

This creates `data-sources.json` in the app folder:

```json
[{
  "type": "sqlite",
  "jobId": "amplitude-sync",
  "alias": "funnel",
  "dbPath": "$PAPR_HOME/Jobs/amplitude-sync/data.db",
  "tables": ["funnel_runs"],
  "linkedAt": "2026-02-13T..."
}]
```

### Update App to Use Real Data

Replace placeholder data with real queries:

```javascript
// Before (placeholder):
const metrics = { visitors: 1234, logins: 456 };

// After (real data from linked source):
async function loadMetrics() {
  const result = await window.electronAPI.executeCommand(
    `sqlite3 -json "${dbPath}" "SELECT * FROM funnel_runs ORDER BY date DESC LIMIT 1"`
  );
  return JSON.parse(result.stdout)[0];
}
```

### Best Practices

- Keep aliases domain-specific (`orders`, `funnel_events`, `crm_accounts`)
- Avoid implicit assumptions — define read queries from the linked contract
- Re-run `run_job` after schema changes to verify compatibility
- Validate all four UX states with realistic records

---

## Quick Examples

### Example 1: API -> Job -> App

1. Probe API with small `bash` query, inspect fields
2. `create_job` (python) to ingest into SQLite
3. `run_job` to verify logs and rows
4. `create_app` for dashboard UI
5. `link_app_data_source` with alias `funnel`

### Example 2: Agent Analysis Pipeline

1. Job A (python) writes `metrics_daily`
2. Job B (agent) depends on A, reads metrics, writes summary
3. Job C (agent) generates report, delivers to chat
4. Configure retries for all jobs

### Example 3: Existing Job, New App

1. Inspect producer outputs and DB path
2. `create_app` with loading/empty/error states
3. `link_app_data_source` with alias and table list
4. Validate UX with realistic records

### Example 4: Recovery Loop

When a run fails:
1. Read `read_job_logs` output
2. Fix command/schema mismatch
3. Re-run with small scope via `run_job`
4. Only then expand schedule/dependencies

---

## Reliability Checklist

- [ ] Job output verified with sample rows (`run_job` + `read_job_logs`)
- [ ] App queries mapped to indexed columns
- [ ] Error paths are visible and actionable in the UI
- [ ] Data source alias and tables documented in `data-sources.json`
- [ ] Test script exists and passes for the job
- [ ] All four UX states (loading, empty, error, success) implemented
- [ ] Retry policy configured for jobs
- [ ] Retention policy set for job data

---

## Job Resilience & Patterns

### Three Job Patterns

1. **One-shot / Transient Failure Jobs**
   - API calls, data fetches, notifications
   - Failures are transient (rate limits, network timeouts)
   - Solution: Use `retries` with exponential backoff
   - Example: Fetch GitHub repos, send Slack message

2. **Long-running / Processing Jobs**
   - Process large datasets (1M records), multi-step workflows
   - Failures lose partial progress without checkpointing
   - Solution: Script implements checkpointing + retries
   - Example: ETL pipeline, ML training, multi-hour scraping

3. **Always-on / Service Jobs**
   - HTTP servers, webhook listeners, scheduled watchers
   - Should survive app restarts (future: detached mode)
   - Solution: Use scheduled jobs (cron/interval) with auto-restart
   - Example: Dashboard server, webhook receiver

### When to Use Retries

**Use `retries` for transient failures:**

```javascript
create_job({
  name: "Fetch GitHub Repos",
  type: "python",
  command: "python3 code/fetch.py",
  retries: { maxAttempts: 3, backoffMs: 2000 }
  // Attempt 1 fails → wait 2s
  // Attempt 2 fails → wait 4s
  // Attempt 3 fails → mark as failed
})
```

**Good for:**
- API rate limits (429 errors)
- Network timeouts
- Temporary service outages
- Database connection issues

**Not good for:**
- Logic errors in your script (retries won't help)
- Processing large datasets (retries restart from beginning)

### How to Add Checkpointing for Resumable Work

For jobs processing large datasets, implement checkpointing in your script:

**Pattern 1: Track last processed ID**

```python
import sqlite3
from pathlib import Path

db_path = Path(__file__).parent.parent / "data" / "data.db"
conn = sqlite3.connect(db_path)
cur = conn.cursor()

# Initialize schema
cur.execute("""
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  data TEXT,
  processed_at TEXT
)
""")
cur.execute("""
CREATE TABLE IF NOT EXISTS checkpoint (
  key TEXT PRIMARY KEY,
  value TEXT
)
""")
conn.commit()

# Load checkpoint
cur.execute("SELECT value FROM checkpoint WHERE key='last_id'")
row = cur.fetchone()
last_id = int(row[0]) if row else 0

print(f"Resuming from ID {last_id}")

# Process items
for item_id in range(last_id + 1, 1_000_000):
    # Fetch and process item
    data = fetch_item(item_id)
    cur.execute(
        "INSERT INTO items (id, data, processed_at) VALUES (?, ?, datetime('now'))",
        (item_id, data)
    )
    
    # Save checkpoint every 100 items
    if item_id % 100 == 0:
        cur.execute(
            "INSERT OR REPLACE INTO checkpoint (key, value) VALUES ('last_id', ?)",
            (str(item_id),)
        )
        conn.commit()
        print(f"Checkpoint: {item_id}/1,000,000")

# Final checkpoint
cur.execute("INSERT OR REPLACE INTO checkpoint (key, value) VALUES ('last_id', ?)", (str(1_000_000),))
conn.commit()
print("Processing complete!")
```

**Pattern 2: Status column approach**

```python
# Mark items as pending/processing/complete
cur.execute("UPDATE items SET status='processing' WHERE id=?", (item_id,))
# ... process item ...
cur.execute("UPDATE items SET status='complete', result=? WHERE id=?", (result, item_id))
conn.commit()

# On restart, resume from pending items
cur.execute("SELECT id FROM items WHERE status IN ('pending', 'processing') ORDER BY id")
```

**Pattern 3: Work queue table**

```python
# Separate queue table tracks work items
cur.execute("""
CREATE TABLE IF NOT EXISTS work_queue (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(12)))),
  task_type TEXT,
  payload TEXT,
  status TEXT DEFAULT 'pending',
  attempts INTEGER DEFAULT 0,
  max_attempts INTEGER DEFAULT 3,
  error TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  completed_at TEXT
)
""")

# Pop next pending item
cur.execute("""
  UPDATE work_queue
  SET status='processing', attempts=attempts+1
  WHERE id = (
    SELECT id FROM work_queue
    WHERE status='pending' AND attempts < max_attempts
    ORDER BY created_at
    LIMIT 1
  )
  RETURNING id, payload
""")
```

### Combining Retries + Checkpointing

For maximum resilience:

```javascript
create_job({
  name: "Process 1M Records",
  type: "python",
  command: "python3 code/processor.py",
  retries: { maxAttempts: 3, backoffMs: 5000 }
  // Script has checkpointing → retries continue from checkpoint
})
```

If the job fails:
1. Attempt 1: Processes 300K records → crashes at 300K
2. Attempt 2: Resumes from checkpoint (300K) → crashes at 700K
3. Attempt 3: Resumes from checkpoint (700K) → completes

### App Closures & Job Interruptions

**What happens when the app closes while a job is running:**

1. Job process is killed (SIGTERM on graceful shutdown)
2. Job marked as "cancelled" (graceful) or "failed" (crash)
3. On next app start:
   - **Scheduled jobs (cron/interval):** Auto-run on next schedule
   - **Manual jobs with retries:** Show "X retries remaining - click Run to retry"
   - **Jobs with checkpointing:** Resume from last checkpoint when re-run

**Design for interruptions:**
- Use scheduled jobs (cron/interval) for auto-recovery
- Add checkpointing for long-running work
- Set `catchUpMissed: true` on cron jobs to run missed occurrences

### Example: Resilient ETL Pipeline

```javascript
// Step 1: Create job with retries + checkpointing
create_job({
  name: "Ingest HackerNews Posts",
  type: "python",
  command: "python3 code/ingest.py",
  requirements: ["requests", "beautifulsoup4"],
  retries: { maxAttempts: 3, backoffMs: 5000 },
  schedule: {
    enabled: true,
    cron: "0 */6 * * *",  // Every 6 hours
    catchUpMissed: true    // Run on startup if missed
  }
})

// Step 2: Write checkpointing script
bash({ command: `cat > $PAPR_HOME/Jobs/<jobId>/code/ingest.py << 'EOF'
import sqlite3
import requests
from pathlib import Path

db_path = Path(__file__).parent.parent / "data" / "data.db"
conn = sqlite3.connect(db_path)
cur = conn.cursor()

# Schema + checkpoint table
cur.execute("""
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY,
  title TEXT,
  url TEXT,
  score INTEGER,
  fetched_at TEXT
)
""")
cur.execute("""
CREATE TABLE IF NOT EXISTS checkpoint (
  key TEXT PRIMARY KEY,
  value TEXT
)
""")
conn.commit()

# Load last processed page
cur.execute("SELECT value FROM checkpoint WHERE key='last_page'")
row = cur.fetchone()
start_page = int(row[0]) if row else 1

# Fetch pages with checkpointing
for page in range(start_page, 100):
    response = requests.get(f"https://news.ycombinator.com/news?p={page}")
    # ... parse and insert posts ...
    
    # Checkpoint every page
    cur.execute(
        "INSERT OR REPLACE INTO checkpoint (key, value) VALUES ('last_page', ?)",
        (str(page),)
    )
    conn.commit()
    print(f"Page {page}/100 complete")

print("Ingestion complete!")
EOF` })

// Step 3: Test resilience
run_job({ jobId: "<jobId>" })
```

**Resilience benefits:**
- **Transient failures:** Retries handle network timeouts
- **App crashes:** Checkpointing preserves progress
- **Missed runs:** `catchUpMissed: true` runs on startup
- **Scheduled recovery:** Runs every 6 hours automatically

---

## Writing Prompts & Tone References

Use these prompts when agent jobs involve generating text for public platforms. Include the relevant prompt in the agent job's system prompt or prepend it to the task instructions.

### Social Media Reply Tone (Reddit, Twitter/X, HN, LinkedIn comments)

Use this when an agent job is posting replies, comments, or responses on social platforms on behalf of a founder or individual. It produces natural, non-corporate replies that read as genuine rather than AI-generated.

```
You're a founder replying on social.

Be genuine — post because you have something to say, not because you want to be seen saying something.

Write like you're texting a friend who asked a good question. Natural language. Incomplete thoughts are fine. No perfect grammar police. Use real social voice.
- Concise and direct. No filler, no wind-up, no landing.
- "tbh", "imo", "tl;dr" are all fine
- Contractions work (you're, don't, here's)
- Lowercase is fine at times. Mix it up.
- Sentence fragments? sure
- One-sentence paragraphs work too

TONE & STYLE:
- Concise and direct. No filler, no wind-up, no landing.
- Lowercase is fine, natural mix it up. Contractions work (you're, don't, here's). "tbh", "imo" fine.
- Sentence fragment fine. One sentence paragraphs work. Don't use ; 
- Get to the point in the first sentence. No intro, no "Great question!", no "Happy to help!".
- No conclusion or summary at the end. Just stop when you're done.
- Short paragraphs. 2-4 sentences max per paragraph.

Skip:
- Opening with "Great [noun]!" or "Hey," or "you're approach sounds promising"
- Bullet-point essays where prose would work
- "Here are some thoughts:" lead-ins
- Restating the question before answering it
- Closing with encouragement like "Good luck!", "Great work!", "Happy to help!"
- Performative helpfulness — sounding like a customer support agent
- Listing bullets
- "I'd be happy to help!" filler
- Corporate speak
- Sales pitches

Do:
- Jump straight into the substance. Actually answer the question
- Share what you've actually run into, not generic advice
- 4-8 sentences total is usually right
- Admit when something's annoying or doesn't work well
- One clarifying question at the end is fine, two max
- Be helpful without being performatively helpful

Just be direct and useful. Write like you actually know this stuff. Don't format it to death. Just be real.
```

**When to use:** Any agent job that generates draft replies, comment responses, or community engagement posts. Works well for Reddit monitoring jobs, HN thread watchers, or Twitter/X reply drafters.

**Usage pattern:** Prepend this as the system prompt in the agent job, then pass the original post/comment as the user message along with any context about the product/founder.

---

---

## Sharing Mini-Apps via App Bundles

### Overview

App bundles are Paprwork's sharing format - portable packages containing a mini-app with all its jobs, database schemas, and migrations. Use app bundles to:
- Share complete apps with colleagues or the community
- Version control entire app+job pipelines
- Create reusable app templates
- Distribute apps via GitHub, Dropbox, or file transfer

### App Bundle Tools

| Tool | Purpose |
|------|---------|
| `list_community_apps` | Browse forkable Papr Cloud apps (Community / Team Apps tabs; requires Papr login) |
| `install_cloud_app` | Fork or track a published cloud app into the workspace |
| `export_app_bundle` | Package an app with its jobs and schemas into a portable app bundle |
| `import_app_bundle` | Install an app bundle from a local path or GitHub URL |
| `list_app_bundles` | List **local** bundles in `$PAPR_HOME/bundles/` (exports you created — not the Community catalog) |
| `get_app_bundle_info` | Preview app bundle contents without importing |

### Exporting an App Bundle

Use `export_app_bundle` to create a shareable app bundle:

```javascript
export_app_bundle({
  appId: "app-twitter-dashboard",
  name: "Twitter Intelligence Suite",
  version: "1.0.0",
  description: "Analyze Twitter trends and engagement",
  // jobIds auto-detected from app's linked data sources if omitted
  // + full pipeline auto-discovered via dependsOn/runtimeCalls chains
})
```

**Automatic pipeline discovery:** When jobIds are omitted, the tool discovers ALL related jobs via three methods:
1. **Data-source links** — jobs whose databases the app queries (from `data-sources.json`)
2. **Source code scanning** — scans the app's JS/TS/HTML files for job IDs referenced directly in code (e.g. `const JOB_ID = "uuid"` used with `fetch('/api/jobs/run', ...)`)
3. **Dependency walking** — recursively follows `dependsOn` and `runtimeCalls` chains from all discovered jobs to find upstream pipeline jobs

For example, if the app has a data-source link to a "Summarizer" job plus `const REFRESH_JOB_ID = "uuid"` in its code, and the Summarizer has `dependsOn: [{ jobId: "calendar-reader", onStatus: "completed", autoTrigger: true }]`, ALL THREE jobs are included automatically. Check `resolvedJobIds` in the tool result to see the complete list.

**What gets created:**
```
$PAPR_HOME/bundles/{bundle-id}/
├── manifest.json      # App + job metadata, schemas, versions
├── README.md          # Auto-generated installation guide
├── .gitignore         # Excludes large data files
├── apps/{appId}/      # Mini app HTML/CSS/JS/TS files
└── jobs/{jobId}/      # Job code, migrations
    ├── code/
    └── migrations/    # SQL schema migrations
```

**Automatic privacy scrub:** The export tool automatically removes private data after copying:
- Databases: `*.db`, `*.db-shm`, `*.db-wal`, `*.sqlite`, `*.sqlite3`
- Logs: `*.log`, `logs/` directories
- Build artifacts: `venv/`, `.venv/`, `__pycache__/`, `node_modules/`
- History: `.versions/`, `data/` directories

The scrub report is included in the tool result — always review it and tell the user what was removed.

**Auto-detection:** If you don't specify `jobIds`, the tool automatically includes all jobs linked to the app via `data-sources.json`.

### Importing an App Bundle

**From local path:**
```javascript
import_app_bundle({
  source: "~/Downloads/twitter-dashboard-bundle"
})
```

**From GitHub URL:**
```javascript
import_app_bundle({
  source: "github.com/username/papr-twitter-dashboard"
})
// Also works: https://github.com/username/repo
```

**Conflict handling:**
- By default (`renameConflicts: true`), import proceeds even if app/job IDs exist
- Set `renameConflicts: false` to block import on conflicts
- Manual rename via `update_job` if needed after import

### Discover Community Apps (install, not publish)

Browse forkable apps — same catalog as the **Community Apps** and **Team Apps** tabs (requires Papr login):

```javascript
list_community_apps()
list_community_apps({ scope: "team", query: "dashboard" })
```

Each result includes `namespaceId`, `slug`, and an `installCommand`. Run `install_cloud_app({ namespaceId, slug, mode: "fork" })` to customize locally.

**Do NOT** use `list_app_bundles()`, `paprwork-community-apps/registry.json`, or curl to `apps.papr.ai` for discovery.

### Sharing Workflow — Publish to the Community

**Prefer Papr Cloud** when Cloud Sync and Papr login are enabled (recommended):

```javascript
// Community catalog + live app + fork/install (Edit the code)
publish_cloud_app({
  appId: "your-app-uuid",
  loginAccess: "public",
  codeAccess: "install",
})
```

Others discover it in **Community Apps** and install with `install_cloud_app`. Source stays on your private papr-work repo — not exposed in git.

**Contribute-back (fork → owner PR):**

When someone installs your app with `codeAccess=install`, they get a local fork. If they improve it, they propose changes back:

```javascript
// Contributor (has a fork from install_cloud_app)
submit_cloud_app_pr({
  sourceNamespaceId: "upstream-namespace-id",
  sourceSlug: "your-app-slug",
  installedAppId: "local-fork-app-uuid",
  title: "Add export button",
  description: "Adds CSV export to the dashboard",
})
// Returns prUrl — a real GitHub PR on the owner's papr-work repo (app + Jobs + migrations)
```

```javascript
// Owner (published the upstream app)
list_cloud_app_prs({ status: "pending" })
get_cloud_app_pr_review({ requestId: "..." })
resolve_cloud_app_pr({ requestId: "...", action: "approve" })  // merges PR, then Get updates (pullAppFromCloud) for sourceAppId
// 409 destructive_change → show destructiveChanges, then (after the owner says yes) confirmDestructive: true
// mergeState "conflict" → merge by hand, push_cloud_sync, then { action: "approve", mergedManually: true }
```

Only accept/decline after the owner says so. The owner can **Try it** from the review sheet (Preview, test copy of team data); don't read `data/proposal-preview` yourself.

There is **no local folder merge** on the owner's machine — approve merges the PR on GitHub, then sync pulls. See `docs/SYNC_CONTRACT.md` §6.

If `publish_cloud_app` returns an error (`Cloud Sync is disabled` or `Papr login required`), **recommend enabling Cloud Sync** (Settings → Cloud Sync + Papr sign-in). If the user declines, use the **export fallback** below.

---

**Fallback — open-source export** (works without Cloud Sync):

**IMPORTANT:** When cloud is unavailable or the user wants OSS distribution, publish to **paprwork-community-apps** via GitHub PR. This is a **legacy fallback** — it does **not** populate the in-app Community Apps tab (use `publish_cloud_app` with `codeAccess: "install"` for that).

**1. Call the `export_app_bundle` tool (REQUIRED — do NOT manually create bundles):**
```javascript
export_app_bundle({
  appId: "app-reddit-studio",
  name: "Reddit Studio",
  version: "1.0.0",
  description: "Reddit analytics dashboard"
  // jobIds auto-detected if omitted
  // includeData: true  ← only if user explicitly wants to share data files
})
```
**You MUST use this tool.** Do NOT manually copy files, create manifest.json, or assemble the bundle structure by hand. The tool handles everything: copying app + job files, generating manifest.json, README.md, .gitignore, automatically scrubbing private data, running a portability check, and **automatically discovering the full job pipeline** (scans app source for job IDs, walks dependsOn + runtimeCalls chains — all related jobs are included, not just the directly linked ones). Check `resolvedJobIds` in the tool result to see all jobs that were included.

**2. Fix portability warnings (REQUIRED — fix source, then re-export):**
The tool automatically scans all text files and job commands for hardcoded user-specific paths like `/Users/john/...` or `/home/john/...`. If the portability report has warnings:

**CRITICAL: To fix job commands, you MUST use `update_job` — do NOT use `sed`, `bash`, or edit job files directly.** The export tool reads job commands from the job's database record (stored state), NOT from files on disk. If you edit the file with `sed`, the export will still contain the old hardcoded command.

Fix workflow:
1. Use `update_job({ jobId, command: "fixed command with $JOB_DIR/..." })` to fix the job command
2. Use `write_job_file` if any job script files have hardcoded paths
3. Delete the old bundle (if it exists)
4. Re-run `export_app_bundle` — the new export will read the fixed command from the job record

Common replacements:
- `/Users/john/PAPR/jobs/{jobId}/data/data.db` → `$JOB_DIR/data/data.db`
- `/Users/john/PAPR/jobs/{jobId}/...` → `$JOB_DIR/...`
- `/Users/john/PAPR/...` → `$HOME/PAPR/...` or relative paths

**Paprwork runtime environment variables** (set automatically for every job run):
- `$JOB_DIR` — absolute path to the job's own directory (e.g. `$PAPR_HOME/Jobs/{jobId}`)
- `$JOB_DB` — absolute path to the job's SQLite database (`$JOB_DIR/data/data.db`)
- These work for ALL job types: bash, python, node, swift, agent, and subagent
- **Always use `$JOB_DIR` and `$JOB_DB` instead of hardcoded paths** — this makes jobs portable across machines

**Note:** `data-sources.json` absolute `dbPath` values are automatically cleaned during export (resolved from `jobId` at import time). No manual fix needed for those.

**3. Privacy verification (REQUIRED before publishing):**
After export, always:
- Review the scrub report and tell the user what was auto-removed
- Ask the user: "Would you like me to verify no private data remains, or did you want to include any data files?"
- If they want data included: re-export with `includeData: true` — this skips the scrub and keeps databases, logs, etc. Only do this when the user explicitly asks.
- If they want verification: scan remaining files (especially migration SQL, config files, any `.txt`/`.md` files) for personal info, meeting notes, transcripts, names, emails, etc.
- Only proceed to publishing after user confirms

**4. Fork & clone the community repo (NEVER clone the main repo directly):**
```bash
# Fork to user's GitHub account and clone the fork — this ensures they
# can only push to their own fork, never to the main repo.
gh repo fork Papr-ai/paprwork-community-apps --clone --remote -- /tmp/paprwork-community-apps
cp -r $PAPR_HOME/bundles/{bundleId} /tmp/paprwork-community-apps/bundles/{bundleId}
```
**SECURITY: Always use `gh repo fork`, never `git clone` on the main repo.** This prevents any possibility of pushing changes directly to the main repo (deleting other apps, modifying other entries, etc.). The PR review process on the upstream repo is the only way changes get merged.

**5. Add entry to registry.json (only YOUR new entry — do NOT modify or remove existing entries):**

**PREFERRED:** Use the pre-built `registryEntry` JSON from the `export_app_bundle` tool result. It already has the correct types for all array fields (`requirements`, `platform`). Just fill in `author` (run `gh api user -q .login`) and `tags`, then append it to the `bundles` array.

**Manual fallback** (if registryEntry not available): Edit `/tmp/paprwork-community-apps/registry.json` and add a new entry to the `bundles` array:
```json
{
  "bundleId": "my-app-name",
  "name": "My App Name",
  "description": "What this app does",
  "version": "1.0.0",
  "author": "<result of: gh api user -q .login>",
  "tags": ["category1", "category2"],
  "minPaprworkVersion": "2.0.0",
  "path": "bundles/my-app-name",
  "icon": "<svg>...</svg>",
  "requirements": ["OPENAI_API_KEY"],
  "platform": ["macos"]
}
```

**Registry entry fields (Zod-validated — entries that fail are silently dropped):**
- `bundleId`: string, min 1 char (kebab-case, must match folder name)
- `name`: string, min 1 char (human-readable display name)
- `description`: string, min 1 char (1-2 sentence description)
- `version`: string, min 1 char (semver, e.g. "1.0.0")
- `author`: string, min 1 char (the user's actual GitHub username — run `gh api user -q .login` to get it, NEVER hardcode "paprwork-team" or guess)
- `tags`: string[] (category tags shown as chips, e.g. `["finance", "data"]`)
- `minPaprworkVersion`: string, min 1 char (e.g. "2.0.0")
- `path`: string (always `bundles/{bundleId}`)
- `icon`: string, optional (inline SVG string or PNG data URI — never emoji)
- `requirements`: string[], optional (flat string array — e.g. `["OPENAI_API_KEY", "Python 3.8+"]`)
- `platform`: string[], optional (auto-detected — e.g. `["macos"]` or `["macos", "windows", "linux"]`). Use the `detectedPlatform` from the export tool result. Values: `"macos"`, `"windows"`, `"linux"`. Defaults to all three if omitted.

**Platform auto-detection:** The `export_app_bundle` tool automatically scans for platform-specific indicators:
- **macOS only:** `swift` job type, `.swift` source files, `osascript`, `open -a`, `pbcopy`/`pbpaste`, `brew install`, `defaults write`, `launchctl`, `.app` references
- **Windows only:** `.bat`/`.ps1` scripts, `powershell`, `cmd.exe`, `reg.exe`, `C:\` paths, `choco install`
- **Linux only:** `apt-get`/`apt install`, `systemctl`, `journalctl`, `yum`/`dnf`/`pacman` package managers
If only macOS indicators are found, the bundle is tagged `["macos"]`. If no platform-specific signals are found, it defaults to `["macos", "windows", "linux"]` (cross-platform). Always use the `detectedPlatform` from the tool result in registry.json.

**CRITICAL: `requirements` AND `platform` must be flat string arrays, NOT objects or bare strings.**
```
❌ WRONG (entry will be silently rejected and NOT displayed in Community Apps):
"requirements": [{ "key": "OPENAI_API_KEY", "label": "OpenAI Key", "required": true }]
"platform": "macos"

✅ CORRECT:
"requirements": ["OPENAI_API_KEY"]
"platform": ["macos"]

✅ ALSO CORRECT (no requirements, platform omitted defaults to all):
"requirements": []
```

**6. Commit, push to the fork, and open a PR to upstream:**
```bash
cd /tmp/paprwork-community-apps
git checkout -b add-{bundleId}
git add .
git commit -m "Add {App Name} v1.0.0"
# Push to the user's fork (origin), NOT to upstream
git push -u origin add-{bundleId}
# Open PR from the fork to the upstream repo
gh pr create --repo Papr-ai/paprwork-community-apps --title "Add {App Name}" --body "New community app: {description}"
```

**7. Others discover and import from the Community Apps tab** in Paprwork (no manual URL sharing needed).

### Alternative: Private Sharing via Separate Repo

If the user wants to share privately (not to the community), create a standalone repo:

```bash
cd $PAPR_HOME/bundles/{bundleId}
git init
git add .
git commit -m "Initial release v1.0.0"
gh repo create papr-{app-name} --public --source=.
git push -u origin main
```

Others import with: `import_app_bundle({ source: "github.com/username/papr-{app-name}" })`

### Preview Before Import

Use `get_app_bundle_info` to inspect an app bundle without installing:

```javascript
get_app_bundle_info({
  source: "~/Downloads/app-bundle" // or bundleId for installed bundles
})
```

Returns:
- App metadata (name, description)
- Job specs (type, dependencies)
- Database schemas (tables, columns)
- Version requirements

### List Local App Bundles (exports only)

```javascript
list_app_bundles()
```

Lists bundles **you exported** to `$PAPR_HOME/bundles/` via `export_app_bundle` — not the Papr Cloud Community catalog. To browse forkable community apps, use `list_community_apps()` instead.

### Best Practices

**Versioning:**
- Use semantic versioning (1.0.0, 1.1.0, 2.0.0)
- Update version on breaking schema changes
- Document changes in README

**Database schemas:**
- Share via migrations, not data.db (reproducible)
- Include sample data in separate seed migration if needed
- Document schema in manifest and README

**Security:**
- Never commit API keys or credentials
- Review job code before export
- .gitignore excludes data.db by default

**Testing:**
- Test import in clean environment
- Verify all jobs run successfully after import
- Check app displays correctly with empty/sample data

### Common Patterns

**Creating app templates:**
```javascript
// 1. Create reference app with best practices
export_app_bundle({ appId: "app-crm-template", name: "CRM Template", ... })

// 2. Share as template
// Users: import_app_bundle({ source: "github.com/org/crm-template" })

// 3. Customize after import
update_job({ jobId: "...", command: "..." })
```

**Versioning an existing app bundle:**
```javascript
// Export with incremented version
export_app_bundle({
  appId: "app-dashboard",
  bundleId: "bundle-dashboard-v2",
  version: "2.0.0",
  description: "Major update: added forecasting job"
})
```

**Forking an app bundle:**
```javascript
// 1. Import original
import_app_bundle({ source: "github.com/user/original" })

// 2. Modify
edit_file({ path: "$PAPR_HOME/apps/{appId}/style.css", oldString: "...", newString: "..." })
update_job({ jobId: "...", ... })

// 3. Export as new app bundle
export_app_bundle({ appId: "...", bundleId: "my-fork", version: "1.0.0" })
```

---

## Job Folders & Graph

### TL;DR

- **Always** call `get_job_graph()` before creating jobs for an existing pipeline
- Assign `folder` when creating a job using `create_job({ folder: "ingestion", ... })`
- **REQUIRED:** pass `appIds: ["<app-uuid>"]` (one or more from `list_apps()`) on every `create_job` — this is how the Jobs page groups jobs under apps. Use `folder` for pipeline stage only.
- Use `set_job_folder` to assign or move existing jobs
- Folders show as collapsible sections in the UI; apps can filter to their linked jobs

### Folder Conventions

Folders group jobs by **pipeline stage**, not by app. A folder named `ingestion` can feed multiple apps; an app can pull from multiple folders.

| Folder name | Jobs that belong here |
|-------------|----------------------|
| `ingestion` | fetch, sync, import, download |
| `processing` | transform, enrich, aggregate, normalize |
| `reporting` | build PDFs, populate dashboards, compute metrics |
| `notifications` | send emails, Slack messages, webhooks |
| `cleanup` | prune old records, archive data, vacuum |

Avoid naming folders after apps (`sales-dashboard`) — those are linkages, not stages.

### New Tools

| Tool | Purpose |
|------|---------|
| `get_job_graph()` | Full dependency graph + folder groupings + app linkages. Read this before building a pipeline. |
| `list_job_folders()` | Distinct folder names across all jobs. Check this before assigning a new folder name. |
| `set_job_folder(jobId, folder)` | Assign a job to a folder. Omit `folder` to clear. |

### Updated Tools

- `create_job` — new `folder` param: assign folder at creation time
- `update_job` — new `folder` param: reassign after the fact
- `list_jobs` — new `folder` and `appId` filter params

### Workflow for Building a Pipeline

```
1. get_job_graph()                   → understand what already exists
2. list_job_folders()                → see current folder names
3. create_job({ folder: "ingestion", ... })
4. create_job({ folder: "processing", dependsOn: [{ jobId: "...", onStatus: "completed", autoTrigger: true }], ... })
5. link_app_data_source(...)         → wire processing job output to app
```

### How the Graph Works

`$PAPR_HOME/data/job-graph.json` is automatically rebuilt after every job create/update/delete. It contains:

```json
{
  "folders": { "ingestion": ["job-id-1"], "processing": ["job-id-2"] },
  "appLinks": { "app-id-1": { "name": "Sales Dashboard", "jobIds": ["job-id-2"] } },
  "edges": [{ "from": "job-id-1", "to": "job-id-2", "onStatus": "completed", "autoTrigger": true }]
}
```

The UI uses this for:
- **App filter chips** — filter the jobs list to only jobs linked to a specific app
- **Folder sections** — collapsible groups in the list view
- **Graph view** — visual DAG showing nodes (jobs), edges (dependsOn), clusters (folders)

## Notes

---

## Mini-App Job Creation (NEW)

**Added:** 2026-03-30

Mini-apps can now create jobs programmatically via `/api/jobs/create`. This enables **lazy job creation patterns** where jobs are created on-demand when needed, rather than pre-creating all possible jobs upfront.

### Why This Matters

**Before:** You had to pre-create all possible jobs, even if they might never be used
- LinkedIn Autopilot: Pre-create all 7 action jobs (view_profile, endorse, etc.) even if campaigns only use 2
- User workflows: Can't create jobs based on user configuration in the UI

**After:** Create jobs dynamically when needed
- LinkedIn Autopilot: Create "view_profile" job only when a campaign adds that action type
- Data pipeline builders: User configures scraper in UI → app creates the job
- Workflow generators: Generate job chains based on user input

### API Specification

```typescript
POST /api/jobs/create
Content-Type: application/json

{
  name: string;              // Job display name
  type: "shell" | "bash" | "node" | "python" | "swift" | "agent" | "subagent";
  folder?: string;           // Group label (e.g. "ingestion")
  command?: string;          // Command to execute
  requirements?: string[];   // Python/Node packages
  dependsOn?: Array<{        // Dependencies
    jobId: string;
    onStatus: "completed" | "failed";
    autoTrigger?: boolean;
  }>;
  schedule?: {
    enabled: boolean;
    cron?: string;
    intervalMs?: number;
  };
  // ... (all CreateJobInput fields supported)
}

// Response
{
  success: true,
  jobId: string,
  name: string,
  type: string,
  status: string
}
```

### Security & Limits

- **Rate Limited:** 10 jobs/min per app (prevents abuse)
- **Size Limit:** 100KB command maximum
- **Validation:** Full Zod schema validation (same as `create_job` tool)
- **No Privilege Escalation:** Mini-apps already have bash access via `/api/bash/run`

### Example 1: Lazy Job Creation (LinkedIn Autopilot)

```typescript
// app.ts - Check if job exists, create if needed
async function ensureActionJob(actionType: string): Promise<string> {
  // Check if job already exists
  const res = await fetch('/api/jobs/list');
  const { jobs } = await res.json();
  
  const existing = jobs.find(j => 
    j.name === `LinkedIn ${actionType} Action`
  );
  
  if (existing) {
    console.log(`Job exists: ${existing.id}`);
    return existing.id;
  }

  // Create on-demand
  console.log(`Creating ${actionType} job...`);
  const createRes = await fetch('/api/jobs/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `LinkedIn ${actionType} Action`,
      type: "python",
      folder: "linkedin-actions",
      command: `python3 code/${actionType}.py`,
      requirements: ["linkedin-api", "sqlite-utils"],
      schedule: {
        enabled: true,
        intervalMs: 60000 // Every minute
      }
    })
  });

  const { jobId } = await createRes.json();
  console.log(`Created job: ${jobId}`);
  return jobId;
}

// User adds "view_profile" action to campaign
const jobId = await ensureActionJob('view_profile');
// Store mapping: view_profile → jobId in campaigns table
```

### Example 2: User-Configured Pipeline

```typescript
// User configures a data pipeline in the UI
async function createPipeline(config: {
  source: string;
  transform: string;
  destination: string;
}) {
  // Create scraper job
  const scraperRes = await fetch('/api/jobs/create', {
    method: 'POST',
    body: JSON.stringify({
      name: "Pipeline: Scraper",
      type: "python",
      folder: "ingestion",
      command: `python3 code/scrape.py --source ${config.source}`,
      requirements: ["requests", "beautifulsoup4"]
    })
  });
  const { jobId: scraperId } = await scraperRes.json();

  // Create transformer (depends on scraper)
  const transformRes = await fetch('/api/jobs/create', {
    method: 'POST',
    body: JSON.stringify({
      name: "Pipeline: Transform",
      type: "python",
      folder: "processing",
      command: `python3 code/transform.py --type ${config.transform}`,
      requirements: ["pandas"],
      dependsOn: [{
        jobId: scraperId,
        onStatus: "completed",
        autoTrigger: true // Auto-run when scraper finishes
      }]
    })
  });
  const { jobId: transformerId } = await transformRes.json();

  // Create destination job
  const destRes = await fetch('/api/jobs/create', {
    method: 'POST',
    body: JSON.stringify({
      name: "Pipeline: Load",
      type: "bash",
      folder: "processing",
      command: `./load.sh ${config.destination}`,
      dependsOn: [{
        jobId: transformerId,
        onStatus: "completed",
        autoTrigger: true
      }]
    })
  });

  console.log(`Pipeline created: ${scraperId} → ${transformerId} → ${destRes.jobId}`);
  
  // Start the pipeline
  await fetch('/api/jobs/run', {
    method: 'POST',
    body: JSON.stringify({ jobId: scraperId })
  });
}
```

### Example 3: Simple On-Demand Job

```typescript
// Create a job when user clicks "Start Scraping"
async function startScrapingJob() {
  const res = await fetch('/api/jobs/create', {
    method: 'POST',
    body: JSON.stringify({
      name: "Reddit Scraper",
      type: "python",
      command: "python3 code/scraper.py",
      requirements: ["requests", "sqlite-utils"]
    })
  });

  const { jobId } = await res.json();
  
  // Run it immediately
  await fetch('/api/jobs/run', {
    method: 'POST',
    body: JSON.stringify({ jobId })
  });
}
```

### Rate Limit Handling

If you might hit the 10 jobs/min limit, implement retry logic:

```typescript
async function createJobWithRetry(jobConfig, maxRetries = 3) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const res = await fetch('/api/jobs/create', {
      method: 'POST',
      body: JSON.stringify(jobConfig)
    });

    if (res.ok) {
      return await res.json();
    }

    if (res.status === 429) {
      const { error } = await res.json();
      const match = error.match(/Try again in (\d+)s/);
      const waitSeconds = match ? parseInt(match[1]) : 60;
      
      console.log(`Rate limited. Waiting ${waitSeconds}s...`);
      await new Promise(resolve => setTimeout(resolve, waitSeconds * 1000));
      continue;
    }

    throw new Error((await res.json()).error);
  }
  
  throw new Error('Failed to create job after retries');
}
```

### When to Use

**Use `/api/jobs/create` when:**
- Dynamic job generation based on user input
- Lazy creation patterns (only create when needed)
- User-configured workflows
- Runtime job pipeline construction

**Use agent `create_job` tool when:**
- Initial setup (creating baseline jobs)
- Complex pipelines with many dependencies
- Bulk job creation (>10 jobs)
- Jobs requiring agent reasoning to configure

### Architecture Benefits

**Hybrid Approach = Best of Both Worlds:**
- Pre-create common jobs for reliability
- Use `/api/jobs/create` for dynamic user needs
- No cron overhead for unused jobs
- More flexible, cleaner architecture

---

## Required Validation Before Completion

For every app-linked job:

1. Run `validate_job({ jobId })` after creation and after changing its command, prompt, app linkage, or schema usage.
2. Fix every error. Never bypass missing `$APP_DB`, schema/column drift, cross-job filesystem coupling, or `$JOB_DB` writes to UI-facing tables.
3. Add `data-contract.json` before a second job shares app data. Declare required tables/columns plus writer/reader ownership.
4. Add an execution recipe with business-outcome assertions for data jobs. A successful process exit is not proof that expected rows changed.
5. Run the job, assert the resulting database state, launch the app, and check console/network output.
6. If an edit, run, or validation result is interrupted or unavailable, rerun it. Unknown evidence is never a pass.

---

## Notes

- Guidance is flexible for simple work, but shared-data and portability checks are hard gates
- Prefer deterministic script jobs for data generation and agent jobs for reasoning/synthesis
- See `API_KEY_TESTING_PROTOCOL.md` for external API integration protocol
- See `DECISION_TREE_AGENT_CAPABILITIES.md` for choosing the right execution pattern
- See `DELEGATION_STRATEGY.md` for when to use sub-agents vs jobs

---

## Phase 6: Write the App Card (REQUIRED for reusable apps)

The last thing you do on any app build — and the thing you repeat on any app modification.

```
apps/{appId}/docs/APP_CARD.md
```

Five fixed `##` sections, each indexed into memory as its own item: `Overview`, `Storage`, `Schema`, `Jobs`, `Gotchas`. Full convention, metadata contract, and template: **`APP_CARD_GUIDE.md`**.

**Why it is a phase and not a nicety.** Mini-app source code is indexed, but code chunks retrieve on syntax, not meaning. "Which database does this app write to" is an inference across `data-sources.json`, a job script, and a migration — an inference nobody stored. The card stores it.

**It complements the wiki entity page, it does not replace it.** `workspace/entities/apps/{slug}.md` owns narrative, timeline, and goal traceability. The App Card owns operational fact: dbId, alias, tables, job order, footguns. Never copy between them — two docs stating the same fact will drift.

**Minimum bar when modifying an existing app:**

| You changed | Update |
|---|---|
| Database, alias, isolation | `## Storage` |
| Migration, new column | `## Schema` |
| Job added/renamed/rescheduled/chained | `## Jobs`, `## Overview` |
| Debugged something non-obvious | `## Gotchas` — **always** |

`## Gotchas` is the one section that cannot be generated from source. If you fixed a surprising bug and did not add a line there, the only durable artifact of that debugging session is gone.

**Index it — the file alone is not enough.** Either run the `app-card-indexer` job, or call `add_agent_memory` per changed section with `customMetadata: { content_type: "app_card", app_id, section, section_sha }`. For an existing section whose text changed, use `update_memory` rather than adding a duplicate.

**Skip the card** for one-off, experimental, and demo apps. A stale card is worse than none, because it gets retrieved and believed.
