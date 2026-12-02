> **Paths:** `$PAPR_HOME` = active org/namespace workspace (`~/Papr/orgs/{orgId}/namespaces/{nsId}/`). See `docs/PAPR_WORKSPACE_PATHS.md`. Prefer app/job tools over raw paths.

# Cloud vs Desktop — Agent Guide

**Audience:** Paprwork agent (system context)  
**Last updated:** 2026-08-26

Use this guide when users ask about running jobs while their Mac is asleep, what syncs automatically, and what still requires the local app.

**Canonical terms (use consistently):**
- **Cloud Sync** — Settings toggle; enables git push, Turso replica sync, vault push, and auto-publish
- **Publish / Publish changes** — UI button in the app tab; same engine as `push_cloud_sync({ appId })` (git **+** Turso ordered flush)
- **Cloud vault** — Integration Keys + platform cookies on the memory server; cloud jobs read vault, **not** desktop keychain
- **Plan A replica** — Registry DB sync mode (`syncMode: "replica"`); Turso primary is authority; desktop tails frames via `papr_db_pull`
- **Sync V3** — Per-app GitHub writer repo for app source (not namespace monorepo `apps/` paths)

---

## Architecture in one sentence

**Desktop gateway when awake; Papr Cloud when the desktop heartbeat is stale.** Same agent stack in cloud (Mastra / pi-ai / tools), different runtime (no Electron, ephemeral workspace per run).

---

## Three sync lanes (do not conflate)

| Lane | What moves | Cloud writes | Desktop reads (on wake) |
|------|------------|--------------|-------------------------|
| **Git (app code — Sync V3)** | App source + linked `jobs/{id}/` at **per-app repo root** | Writer ops via [`finalizeAppRepoMutation`](../src/gateway/services/syncV3/finalizeAppRepoMutation.ts) — desktop flush **and** cloud sandbox debounced push | Revision subscriber + `pullAppCodeFromRepo` |
| **Git (legacy namespace)** | `data/jobs.json`, `workspace/` scaffold | Memory server git writeback for workspace-chat bootstrap only — **not** app source | Heartbeat pull |
| **Turso (Plan A replica)** | Registry + linked job DB user tables | Turso **primary** authority; cloud gateway writes primary directly | Desktop embedded replica: `papr_db_pull` / heartbeat → `pull()` tails frames; offline writes queue → `papr_db_push` on reconnect |
| **Chat** | Main chat history | Ephemeral job sessions in cloud | `~/.paprwork-v2/chats.db` (local-first, not in git) |

**Agent trap — namespace git vs per-app repo:** Local `git ls-files apps/{appId}/` reads the **legacy namespace monorepo**. Sync V3 app code is **not** uploaded there. Always use `get_cloud_sync_status({ appId })` → `appWriterRepo` (clone URL, last commit, Sync V3 status) or `inspect_cloud_repo({ appId, action: "list"|"read" })` to verify cloud app files.

**Published mini-apps** on `apps.papr.ai` read Turso directly — they see DB changes as soon as cloud pushes Turso, without waiting for desktop pull.

---

## Q: Published app "Run now" — does desktop need to be awake?

**No.** When a visitor or owner clicks **Run now** in a published mini-app (or share link), the app calls `POST /api/jobs/run` on **Cloud App Host** (`apps.papr.ai`). That runs python/node/bash/agent jobs in a **cloud sandbox** — same job types as desktop, different runtime.

| Requirement | Why |
|-------------|-----|
| Job code in **per-app GitHub repo** (`jobs/{jobId}/`) | Cloud reads from synced repo, not local `$PAPR_HOME/Jobs/` |
| Integration keys in **cloud vault** | Desktop keychain is unavailable when Mac is asleep |
| Job not `local-only` / LinkedIn CDP | Requires desktop browser session |

**Do not** tell users to wake Paprwork for published-app Run now failures — debug with `inspect_cloud_repo`, vault/catalog keys, and `query_cloud_turso`.

**Different path — scheduled jobs:** Memory scheduler + `desktopHeartbeat` / `pendingCloudRuns` applies when **cron/interval** jobs defer to desktop or queue while asleep. See scheduler section below.

**Bulk DB from mini-apps (desktop + cloud):** `POST /api/db/batch` = reads only; `POST /api/db/write-batch` = up to 25 writes (optional `atomic: true`). Same endpoints on `apps.papr.ai`.

---

## Q: Do users/agents need to do anything for cloud agent jobs?

**Mostly no — per run.** Once infrastructure is wired:

1. User has Cloud Sync + vault keys synced while desktop was awake
2. Memory scheduler sees stale desktop heartbeat (Mac asleep / app quit)
3. Memory prepares run context (repo token, Turso creds, vault LLM auth)
4. Memory calls **Cloud Agent Gateway** → same `runIsolatedJobSession` as desktop
5. Agent uses tools, can write `JOB_DB` / `APP_DB` → Turso push at end
6. Memory writebacks `jobs.json` on GitHub

**User/agent does NOT pick “run in cloud” per job** — routing is automatic from schedule + heartbeat.

**Exception — manual cloud test (desktop awake):** Users can click **Run in Cloud** in Jobs UI, or agents can call `run_job({ jobId, runtime: "cloud" })`. This pushes git, runs via `POST /v1/cloud/runtime/job-run`, appends logs locally, then pulls git + Turso. Use this to verify cloud execution without putting the Mac to sleep.

**Prerequisites (one-time / while awake):**

- Cloud Sync enabled; workspace pushed to GitHub cloud repo
- **Vault sync:** Integration Keys and Platform Connection cookies push to the **cloud vault** when desktop syncs while awake — cloud jobs cannot read local keychain directly
- Production: `CLOUD_AGENT_GATEWAY_URL` + matching `PAPR_CLOUD_AGENT_GATEWAY_KEY` on memory server; gateway deployed to Cloud Run
- Job definition + code already in cloud git repo (not only on local disk)

**If local edits never pushed before sleep:** cloud runs the **old** GitHub version.

---

## Q: Scheduler sync — local vs cloud, duplicate runs?

**Not a shared live scheduler.** Coordination model:

| State | Who runs scheduled jobs |
|-------|-------------------------|
| Desktop awake (heartbeat fresh ~60s) | **Local** `JobsScheduler` — cloud scheduler **defers** |
| Desktop asleep / no heartbeat | **Cloud** memory scheduler |

**After cloud run:** memory updates `jobs.json` (`lastRunAt`, status, output) via git writeback. On wake, desktop heartbeat receives `pendingCloudRuns` → pulls git (+ optional Turso).

**Local priority when awake:** yes. Fresh heartbeat = cloud does not schedule that user's jobs.

**Duplicate-run edge case:** if desktop wakes before git pull completes, local scheduler might still see pre-run `jobs.json` briefly. Mitigated by pull on heartbeat; not a hard distributed lock.

**Agents should not manually “run this in cloud” for production scheduling.** Use normal job scheduling; the platform routes. For **testing** cloud behavior while awake, use `run_job({ runtime: "cloud" })` or the Jobs UI **Run in Cloud** button.

---

## Q: Turso updated in cloud — does local SQLite update?

**Yes, on wake — via Plan A embedded replica pull (not legacy sync-index CDC).**

Flow (registry DBs with `syncMode: "replica"`):

1. Cloud gateway: writes go to Turso **primary** (direct adapter or replica service online path)
2. Agent/job writes during cloud run land on primary
3. Desktop on wake: heartbeat / manual sync runs **`papr_db_pull`** (or app Publish changes / `push_cloud_sync` pull-before-push bookends) → local embedded replica tails new frames
4. Agent tools: `papr_db_sync_status` shows `online`, `pendingPush`, `migrationConflict` — use `papr_db_push` / `repair_cloud_sync` when blocked

**Legacy path (`syncMode: "legacy"`):** still uses Papr's old workspace-log CDC + optional `sync-index` polling until cutover. Prefer replica tools when status shows `syncMode: "replica"`.

**Replica `pendingOps` / `cdcOperations` is not legacy CDC:** On `syncMode: "replica"` (including new post-replica apps), those fields are Turso Sync's normal pending-push counter. Run Publish changes or `papr_db_push` — do not assume cutover or legacy sync is needed.

**Published cloud apps:** read Turso primary live — no desktop pull needed for those UIs.

**Unpublished local mini-apps:** need desktop replica pull (or open app after sync) to see cloud-written rows in local SQLite.

---

## Q: What context do cloud agent jobs have?

### ✅ Available in cloud gateway runs

| Resource | How |
|----------|-----|
| **Git repo clone** | Full `PAPR_HOME`: `Jobs/`, `apps/`, `data/jobs.json`, `workspace/` |
| **Tools (most)** | bash, filesystem, papr_memory, appJobs, planning, etc. — same registry |
| **Skills** | Bundled `preloaded-*` skills in gateway image; `read_skill` works |
| **Workspace files** | `MEMORY.md`, `IDENTITY.md`, `AGENTS.md`, `TOOLS.md`, `BRAND.md`, daily logs — if synced under `workspace/` in git |
| **JOB_DB / APP_DB** | Env vars + Turso bookends |
| **LLM auth** | Vault-resolved API keys / OAuth tokens (if previously synced from desktop) |
| **Papr Memory API** | `search_agent_memory`, `add_agent_memory`, schemas, etc. via `PAPR_API_KEY` |

### ⚠️ Partial / gaps in cloud today

| Resource | Gap |
|----------|-----|
| **Sleep / Wiki preflight** | Desktop `AgentJobExecutor` injects chat summaries + job activity before run. Cloud gateway receives prompt from memory server **without** that preflight unless memory adds it. Sleep job may miss recent chat context in cloud. |
| **Main chat history** | Lives in `~/.paprwork-v2/chats.db` — **not** in git. Cloud job sessions are isolated `job:{id}:{runId}`. No access to desktop chat threads unless via Papr Memory search tools. |
| **Plans** | `$PAPR_HOME/data/plans.db` — local SQLite, not in cloud git repo |
| **Subagent profiles** | From repo — planned, not fully wired in cloud prep |
| **Code index / hybrid grep** | Desktop file watcher + Papr Memory code schema — not in cloud gateway |
| **Custom keys at runtime** | Only keys already in vault; no keychain / no new `request_key` UI |
| **Delegation UI** | Subagent jobs can run batch-style; no live MiniChatCard |

### ❌ Not available in cloud

- **Ollama** (local only)
- **Electron IPC** (`window.paprAPI`, attachments, permission prompts)
- **Browser automation** — ✅ Playwright Chromium in cloud agent gateway container
- **Unpublished mini-apps** in Electron tabs (published `apps.papr.ai` ✅)
- **CloudSync push** from cloud gateway (by design — memory owns git writeback)

---

## Q: What's still missing (priority list)

### P0 — Required for production parity

1. **Deploy Cloud Agent Gateway** + set `CLOUD_AGENT_GATEWAY_URL` on memory server
2. ~~**Playwright in gateway container**~~ — ✅ `Dockerfile.cloud-agent-gateway` (bookworm + Chromium)
3. ~~**Turso pull on cloud run wake**~~ — ✅ Plan A replica pull on heartbeat + `papr_db_pull` (legacy sync-index still for `syncMode: "legacy"`)
4. **Sleep/Wiki preflight in cloud path** — memory or gateway must inject same context as `AgentJobExecutor`

### P1 — Important gaps

5. Memory `sessions/stream` → gateway SSE (cloud chat while browser-only)
6. `record_cloud_job_run` + desktop notification parity after cloud runs
7. **WorkspaceService / PlanService** use `getPaprRoot()` — cloud multi-run containers need singleton reset per run
8. OAuth token refresh in cloud (v1: desktop re-pushes vault)
9. Subagent profiles loaded from repo in cloud prep

### P2 — Future

10. Delegation nested cloud runs (v2)
11. MCP bridge (cloud compute + local tools)
12. Full Papr Web chat (Phase 5)
13. Shallow clone caching per user

---

## Agent decision tree

```
User asks to run something while Mac might be asleep
│
├─ Is it a scheduled job already in jobs.json + GitHub?
│   └─ YES → Explain it runs automatically in cloud when asleep (if vault + sync OK)
│
├─ Did they edit job locally today?
│   └─ YES → Remind: push/sync while awake or cloud runs old version
│
├─ Does job need browser / Ollama / desktop chat history?
│   └─ YES → May fail or be incomplete in cloud until gaps closed
│
├─ Does job write SQLite user tables?
│   └─ YES → Turso push in cloud ✅; desktop sees data after wake + Turso pull
│
└─ Published app should show new data?
    └─ YES → Turso push is enough; app reads cloud DB directly
```

---

## Fork install and contribute-back

| Role | Action | Tools |
|------|--------|-------|
| **Publisher** | Share with `codeAccess=install` via `publish_cloud_app` | Others install with `install_cloud_app` |
| **Contributor** | Edit local fork; propose changes | `submit_cloud_app_pr` → GitHub PR on owner's papr-work repo |
| **Owner** | Review incoming PRs | `check_cloud_app_contributions` / `list_cloud_app_prs` → `get_cloud_app_pr_review` → `resolve_cloud_app_pr({ action: "approve"|"reject" })` |

Approve **merges the PR on GitHub** (via Papr GitHub App), then the owner's desktop runs `pullNow()` — there is no copy-from-contributor-folder merge on the owner's machine. Details: `docs/SYNC_CONTRACT.md` §6.

**Owner review (share bar → review sheet):** each proposal shows plain-language **Checks** (builds on Live, data change, rows lost). **Try it** runs the proposal in Preview on a test copy of the team's data; **Ask Pen** / **Merge with Pen** open a chat with the request id and checks.
- Recommend; don't accept/decline until the owner says so.
- `resolve_cloud_app_pr` approve → 409 `destructive_change`: show `destructiveChanges` in plain words, retry with `confirmDestructive: true` only after a yes.
- `mergeState: "conflict"` (Needs update): read both versions (`read_cloud_app_pr_file` + `read_file`), show the merge, write locally after OK (lands in Preview), `push_cloud_sync`, then approve with `mergedManually: true` (409 `merge_not_published` = wait and retry). Keep the proposal's migrations as separate files; never renumber published ones.

---

## Team copy can't reach the team's data ("cloud returned a different database")

**Symptom:** a teammate's copy of a team app fails every read with
`Can't reach the team's data for <db>: … the cloud returned a different database than this team copy uses`
(newer builds name the app and link, e.g. `GTM Gap Audit — Report ("audit") expects this database from its publisher…`).
"Get updates" may still say **Up to date**.

**What it means:** this Mac refused a database token because it points at someone else's copy of that database. That's a safety check, not an outage: reading it would show the wrong (often empty) data. Almost always the cause is a **bad link in the copy's `data-sources.json`**: a link name the publisher uses (like `audit`) pointing at a *different* database, often another team app's.

**Key facts:**
- **Team install** (`papr-cloud-lineage.json` → `databasePolicy: "shared"`): same database ids as the publisher, data lives in the publisher's cloud copy. **Own-data copy** (Community install / Duplicate): new ids, own empty databases.
- The publisher's links as last pulled are in `$PAPR_HOME/data/live-code/{appId}/data-sources.json`. Compare the teammate's `apps/{appId}/data-sources.json` against it.
- Before v2.7.15, updates only **added** links, so a publisher could never remove a teammate's bad link by republishing. From v2.7.15: updates follow the publisher's removals and changes, and at startup a team copy drops a link that **duplicates** one of the publisher's link names but points at another database. The old file is backed up to `$PAPR_HOME/data/team-link-repairs/`.

**Diagnose (in this order):**
1. Read the error: note the database (`p-…-d-xxxxxxxx` → `db-xxxxxxxx`) and, if shown, the app and link.
2. Find which apps link that database: `grep -l "db-xxxxxxxx" $PAPR_HOME/apps/*/data-sources.json`, then read each app's `metadata.json` title.
3. For each, compare its `data-sources.json` with `data/live-code/{appId}/data-sources.json`. Look for the same `alias` twice, or an alias whose `dbId` differs from the publisher's.
4. Is this database really another app's? Check which app the publisher uses it in. If another team app owns it, the link in *this* app is the mistake.
5. Server side (Papr staff only): token requests for that database should log `shared=True app_scoped=True` for the publisher's segment.

**Fix (least to most disruptive). Confirm with the user before changing files.**
1. **Remove the bad link** from that app's `data-sources.json`, keeping the publisher's link for the same name. Then rebuild and reload the app. Never delete the database: it may be another app's real team data.
2. **Restart Paprwork** (v2.7.15+): the startup repair drops duplicate bad links automatically, but only when the publisher's link for that name is also present.
3. **Reinstall the app from Team Apps.** A team install reuses the same database ids and keeps the existing local data; it rewrites links from the publisher's version. Warn the user first: local code edits in that copy are lost unless they were proposed to the publisher.

**Don'ts:**
- Don't tell the publisher to republish or "link it too and not use it". Before v2.7.15 that can't remove a teammate's link, and the publisher linking it would point the token at the wrong owner.
- Don't delete the "wrong" database. Only delete an **empty** stray copy (0 rows / 0 bytes in the teammate's own segment), after the app works again.
- Don't "fix" it by turning off the check or pointing the copy at its own segment. That shows empty data and hides the real problem.

**Verify:** the app loads the team's rows (compare a count with the publisher), and the error stops recurring.

---

## Related docs

- `docs/CLOUD_AGENT_GATEWAY_PLAN.md` — full lifecycle
- `docs/PAPR_CLOUD_RUNTIME_PLAN.md` — scheduler, heartbeat, sandboxes
- `src/resources/agent-docs/APP_AND_JOBS_GUIDE.md` — job creation patterns
