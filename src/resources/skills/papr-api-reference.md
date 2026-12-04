---
id: preloaded-papr-api-reference
name: Papr API Reference (lookup)
description: How to find Papr platform API contracts — mini-app HTTP, SDK, and agent tools. Use get_papr_api_reference first; this skill covers workflow and common patterns.
---
# Papr API Reference

## Golden rule

> **Contract** (method, path, body, limits) → `get_papr_api_reference({ query: "..." })`  
> **Workflow** (stages, architecture, anti-patterns) → `read_skill({ skillId: "preloaded-app-and-jobs-guide" })`

Do not discover Papr APIs via memory search, grep, or curl loops on `localhost:18789`.

---

## Surfaces

| Surface filter | What it covers |
|----------------|----------------|
| `mini-app-http` | Same-origin `/api/*` from mini-app iframe (desktop + cloud) |
| `mini-app-sdk` | `import { papr } from '/__papr__/papr-sdk.ts'` and related modules |
| `agent-tool` | Chat agent tools (`create_app`, `run_job`, memory, etc.) |
| `desktop-gateway` | Paprwork gateway routes while building (sync, publish) |
| `cloud-gateway` | Subset also on `apps.papr.ai` |

---

## High-traffic mini-app patterns

### Reads — prefer batch

```javascript
const res = await fetch('/api/db/batch', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    statements: [
      { sql: 'SELECT COUNT(*) AS n FROM leads' },
      { sql: 'SELECT * FROM settings LIMIT 1' },
    ],
  }),
});
const { results } = await res.json();
```

Aliases: `/api/db/query-batch`, `/api/db/read-batch` (same handler).

### Writes — prefer write-batch + atomic

```javascript
await fetch('/api/db/write-batch', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    atomic: true,
    statements: [
      { sql: 'INSERT INTO t (k) VALUES (?)', params: ['a'] },
      { sql: 'INSERT INTO t (k) VALUES (?)', params: ['b'] },
    ],
  }),
});
```

Limit: **25** statements per batch read or write.

### Live refresh — SDK not raw SSE

```javascript
import { papr } from '/__papr__/papr-sdk.ts';

papr.jobs.subscribe({
  jobIds: [JOB_ID],
  dbIds: [REGISTRY_DB_ID],
  debounceMs: 300, // optional — coalesce onDbChanged when loadData is heavy
  onDbChanged: () => loadData(),
});
```

Route: `GET /api/jobs/events` (SSE) — see catalog entry `jobs-events-sse`.

### Notifications — mention a teammate

Kind ids are lowercase dotted and yours (`comment.mention`, `task.assigned`); `app.*`, `mention.*`, `chat.*`, `job.*`, `billing.*` are reserved for Papr.

```javascript
import { papr } from '/__papr__/papr-sdk.ts';
const people = await papr.people();                       // [{ userId, name, email, me }] — same org
const me = people.find((p) => p.me);
// @-picker in your comment box: filter `people` by name, then on save:
await papr.notify({ kind: 'comment.mention', to: mentionedIds, key: `${comment.id}`,
  title: `${me.name} mentioned you on ${deal.name}`, body: comment.text.slice(0, 140) });
```

They get it in Focus, the bell and (per their settings) on desktop, on every device; you don't. Up to 20 people per call, rate-limited. A mention someone must act on: add `needsAction: true` (below).

### Notifications — from jobs and backend actions

`papr_notify` (Python, bundled; desktop runs) is `papr.notify` for scripts: same declared kinds, `key`, `level`,
`to`, `needs_action`, `actions`. The app is the job's own (its `appIds`) or the backend action's app.
Use it for alerts and run results instead of mentions or `notification.show`.

```python
from papr_notify import notify, resolve, people
notify("export.done", f"Saved {n} users", key="export")                 # FYI to you, updates in place
notify("ops.incident", title, key=f"policy:{pid}", needs_action=True,   # condition for the team
       to=[p["userId"] for p in people()])
resolve(f"policy:{pid}")                                                # fixed: cleared for everyone
```

### Notifications — action items with buttons

Declare the kind in `metadata.json` (`"notifications": { "kinds": [{ "id": "approval.needed", "label": "Something needs your approval", "level": "priority" }] }`), then:

```javascript
import { papr } from '/__papr__/papr-sdk.ts';

// Ask (add to: [userId] from papr.people() to ask a teammate). key = your own id.
await papr.notify({ kind: 'approval.needed', key: req.id, title: `Approve: ${req.what}`, needsAction: true,
  actions: [{ label: 'Approve', id: 'approve' }, { label: 'Reject', id: 'reject' }] });

// Register at startup: Papr opens the app, then hands it the press ('done' when they press Done).
papr.onNotificationAction(async ({ key, action }) => {
  await setState(key, action);
  if (action !== 'done') await papr.notify.resolve(key); // clears it for everyone it was sent to
});
```

**Published apps (apps.papr.ai):** the same calls work for the signed-in visitor (signed out → `{ sent: false, reason: 'signed-out' }`). Add a bell to your header and its buttons reach the same `onNotificationAction`:

```html
<papr-notifications></papr-notifications>  <!-- registered by the papr-sdk import; hidden inside Papr Work -->
```

Never use `paprAPI.invoke('notification.show')` for new apps: it has no kinds, so users can't turn it off by kind.

---

## Agent equivalents

| Mini-app HTTP | Agent tool |
|---------------|------------|
| `/api/jobs/run` | `run_job` |
| `/api/jobs/create` | `create_job` |
| `/api/db/*` | Build app code; agent uses `read_app_file` / `write_file` on app sources |
| Cloud publish | `publish_cloud_app`, `get_cloud_publish_config` |

---

## Debug (humans / scripts)

- Full JSON: `GET http://localhost:18789/api/dev/papr-api-catalog`
- Search: `GET http://localhost:18789/api/dev/papr-api-catalog?q=write-batch&surface=mini-app-http`

Generated file on disk: `src/resources/papr-api-catalog.json` (rebuilt on `npm run build:gateway`).
