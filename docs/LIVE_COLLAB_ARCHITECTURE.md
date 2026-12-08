# Live collaboration for mini-apps

Status: proposal (from inc-20261207-app-host-slo). Owner: platform.

## Problem

Mini-apps that keep typed content in sync do it by sending the **whole document**
to a **backend action** (one Python process per call) on every edit. That is:

- expensive: a 14 KB plan re-sent every 2–3 s per typist, each call ~2 s of work;
- unsafe with two editors: last writer wins, the other person's edits vanish;
- slow to show to others: they only see changes when they reload or poll.

Backend actions are request/response compute. Live editing is a different shape:
many tiny edits per second, a long-lived connection, and edits from several people
that must merge.

## How Google Docs, Figma, Notion, Linear do it

All of them share the same four parts; they differ in the merge algorithm.

| Part | What it does |
|---|---|
| Local-first state | The editor applies the keystroke locally at once. The network never blocks typing. |
| Small deltas | Only the change goes out ("insert 'a' at 1532"), batched every ~50–200 ms, not the document. |
| One persistent connection per open doc | WebSocket to a server that owns that document's session (Docs: per-doc server; Figma: one process per file; Liveblocks/Yjs: a room). The server orders and rebroadcasts deltas to everyone in the room. |
| Merge-able edits | Google Docs uses Operational Transform (server rewrites concurrent ops). Figma uses last-writer-wins per property. Notion/Linear-style and most new systems use CRDTs (Yjs, Automerge) — edits merge in any order with no central rewrite. |
| Compacted persistence | The server doesn't write every keystroke to the database. It keeps the doc in memory, appends updates to a log, and snapshots every N seconds / when the room empties. |

Presence (cursors, "Amir is typing") rides the same connection but is never persisted.

## Proposed Papr primitive: `papr.live`

```ts
import { papr } from '/__papr__/papr-sdk.ts';
const doc = await papr.live.open(`plan:${planId}`);   // Yjs Y.Doc under the hood
const text = doc.getText('body');                      // bind to an editor (y-prosemirror, y-codemirror, or textarea binding)
doc.presence.set({ name, cursor });
doc.on('synced', () => …);
```

### Pieces

1. **Client (SDK)**: Yjs doc + IndexedDB persistence (offline, instant reload) +
   WebSocket provider. Batches updates (~100 ms). Reconnects and re-syncs from
   state vectors, so nothing is lost while offline.
2. **Relay (new Cloud Run service `papr-live`)**: y-websocket-compatible rooms.
   - Room key = `namespace/app/docId`; auth reuses the app-host session + `canRead`/`canWrite`
     (read-only users receive updates but their writes are dropped).
   - Session affinity so a room lives on one instance; Redis pub/sub (or Memorystore)
     as the fan-out between instances when a room spans them.
   - WebSockets need `timeoutSeconds` up to 3600 and `sessionAffinity: true`; this is
     why it is a separate service, not the app host (which is sized for short requests).
3. **Persistence**: on idle (2 s) / room empty / every 30 s, write the merged Yjs
   state to the app's Turso DB, table `_papr_live_docs(doc_id PK, state BLOB, updated_at)`,
   plus an optional plain-text/JSON projection column the app can query and index
   (`papr.search`). One write per doc per few seconds, regardless of typists.
4. **Server-side reads**: backend actions and jobs read the projection (or decode
   the state with `y-py`) — e.g. score the plan, export, AI review — without
   joining the room.
5. **Limits**: per-room max clients, max update size, per-connection update rate;
   rooms idle > 10 min are flushed and closed.

### What it replaces in the ISR Academy app

`srp` draft saves → `papr.live.open('srp:'+planId)`. AI turns and scoring stay
backend actions/jobs that read the persisted projection.

## Build order

| Step | Scope | Gives |
|---|---|---|
| 0 (done) | `papr.autosave`, backend limits, lint | Safe single-author drafts today |
| 1 | `papr-live` relay (Yjs, single region, affinity, no Redis), Turso snapshot, SDK `papr.live.open` + textarea binding | Two people editing one plan; offline-safe |
| 2 | Presence + cursors; rich-text bindings (ProseMirror/CodeMirror) | Docs-like UX |
| 3 | Redis fan-out, room metrics, per-app quotas | Scale past one instance per hot room |
| 4 | Desktop: same SDK against a local relay in the gateway, synced through Turso | Works in Papr Work offline and cloud |

## Why not the alternatives

- **Turso/SQLite row sync as the live channel**: row-level last-writer-wins, writes
  per keystroke, and change propagation in seconds — wrong grain for text.
- **OT (Google Docs style)**: needs a central sequencer per doc and per-type transform
  functions; CRDTs give the same UX with simpler servers and offline support.
- **Third-party (Liveblocks, PartyKit)**: fastest to ship; reasonable for step 1 if we
  accept data leaving our stack and per-MAU pricing. Yjs keeps the protocol open so we
  can start hosted and self-host later.
