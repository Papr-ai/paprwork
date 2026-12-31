# Context Bench

**Review-session preflight:** see [decision, fixtures and local commands](../../docs/CODE_SEARCH_DECISIONS.md#evidence-and-replay). This runs in addition to the private baseline, not as extra rows in its denominator.


Regression gate for how an agent recovers **earlier context**: something said 300 messages ago in a long chat, a fact
from another chat, a line in a document, or a question whose answer sits in the graph or an app database. Curation
Bench covers code files; this covers everything else the agent has to remember.

**Dataset (v1, 106 questions, hand-written with gold answers).** Built the Curation Bench way: every question was
written by hand against the real corpus, and every gold string was checked to appear in it (or in the SQL/GraphQL
result for structured questions).

| Group | n | What it tests |
|---|---|---|
| `chat_short` | 40 | One-line lookup of a fact said earlier in a 600-message chat ("Which IPs did I add to the dev MongoDB project?") |
| `chat_long` | 15 | 2–3 sentence, specific questions, the way people actually ask |
| `chat_full` | 12 | "Bring back that whole message": hit only if the exact earlier message comes back complete |
| `other_chat_*` | 15 | Facts from 6 other chats, with 20 unrelated chats as distractors |
| `document` | 12 | Facts inside Papr documents (30 docs in the haystack) |
| `graph` / `structured` | 12 | Investor/customer questions answered by the graph (GraphQL) or the data room DB (SQL), some multi-hop |

Haystack: 27 chats + 30 documents, cut into 5,689 units (2,000-char windows of one message or doc section), frozen at
a cutoff timestamp so later turns can't leak in.

**Methods.** `grep` (the keyword an agent would pick, results in file order), BM25, dense retrieval with
papr-embed (on-device 0.6B on the Neural Engine; cloud schema-4B with `memory:personal`), hybrids by reciprocal-rank
fusion, + Jev rerank of the top 20, production Papr memory search, and SQL/GraphQL. Each method runs at K = 3/5/10
and three context shapes: the chunk, the whole message, or the message with its neighbours.

**Metric.** Hit@K, p95 retrieval latency, tokens the agent would read, and Papr's Retrieval Loss:

```
Retrieval-Loss = −log10(Hit@K) + 0.5 · p95_ms / 100 + 0.01 · tokens / 1,000
```

**Gate.** `baseline.json` lists the shipped arms. CI fails if one drops more than 2 hits at its K or hands the agent
15% more tokens (latency is reported but not gated: it is runner noise), comments the table on the PR and opens an issue. Runs on every PR so it can be a required check: PRs that don't touch the grep hook, the on-device embedder, Jev or
memory search pass in seconds without running the bench. It also runs on every push to `master` and `development`; and weekly, because the memory server
and Jev change without a paprwork PR.

**Shipped path.** `src/core/tools/contextSearch/` is the arm Context Bench picked, in the product: BM25 (SQLite FTS5,
same tokens) + on-device papr-embed 0.6B (int8 vectors), reciprocal-rank fusion, Jev rerank of the top 20, whole
message / doc section back. It indexes chats.db (user + assistant text only) and `documents/` on the device, and
answers `search_agent_memory` (as `onDeviceContext`, next to the cloud results) and greps of `documents/` and the
chat export. `shipped.mts` runs that code over this dataset (not a re-implementation):

```sh
npx tsx scripts/context-bench/shipped.mts ctx/data                 # BM25 + dense
PAPR_API_KEY=... npx tsx scripts/context-bench/shipped.mts ctx/data --jev
```

| Arm (whole message) | K=3 | K=5 | K=10 |
|---|---|---|---|
| run.py `bm25+dense+jev ane-0.6b` (Nov 19) | 80 | 83 | 86 |
| shipped `searchContext` + live Jev (Nov 29) | **80** | **83** | **88** |
| shipped, no Jev | 65 | 76 | 83 |
| production memory search (chunk) | | 39 | |

chat_full ("bring back that message"): 11 of 12 at K=5 in both. Per-arm parity with run.py: BM25 alone 79 vs 76 at
K=5 (FTS5 BM25 is slightly better than rank_bm25), dense alone 57 vs 57, int8 vectors 57 vs 57 for float32.

**Run it locally.**

```sh
B=gs://papr-hne-artifacts/context_bench/dataset/v1
gcloud storage cp -r "$B/*" ctx/data/
CTX_BENCH_DATA=ctx/data python scripts/context-bench/run.py lex dense
PAPR_API_KEY=... CTX_BENCH_DATA=ctx/data python scripts/context-bench/run.py jev memory structured
python scripts/context-bench/gate.py ctx/data/results_*.json --baseline scripts/context-bench/baseline.json
```

**Rebuilding the dataset** (only when you add questions or the corpus changes): `build_corpus.py` freezes the
haystack from a local workspace, `embed_local.py` embeds it on the Neural Engine with the shipped CoreML helper,
`embed.py <model> [band_schema]` embeds it with a cloud model. Upload `data/` to a new `dataset/vN` and bump
`DATA_VERSION` in the workflow.

**Bench workspace (memory search + GraphQL arms).** These arms read a real Papr workspace, so they run against a
bench-only namespace, `ci-bench`, never a person's workspace (anyone with write access to the repo can read repo
secrets). `seed.py` loads the dataset into it through the production paths: chats through `POST /v1/messages` (the
path Papr Work syncs with, analysed every 15 messages and flushed at the end of each chat), doc sections through
`/v1/memory/batch`, and the companies the GraphQL questions read as manual graph nodes. It is safe to re-run (a
local ledger skips what is already there) and writes a manifest. The write key it uses stays on the operator's
machine; CI only holds a read-only key on `ci-bench` (`CONTEXT_BENCH_PAPR_API_KEY`).

```sh
PAPR_BENCH_WRITE_KEY=... CTX_BENCH_DATA=ctx/data python scripts/context-bench/seed.py --limit-chats 1 --limit-docs 2   # smoke
PAPR_BENCH_WRITE_KEY=... CTX_BENCH_DATA=ctx/data python scripts/context-bench/seed.py                                  # full
```

Adding data: add questions or sources, build `dataset/vN+1`, run `seed.py` with `CTX_BENCH_VERSION=vN+1` (it adds only
new items), then reset the memory-arm baseline in the same PR. Bench searches are tagged `useCase: eval_bench` and
seeded messages are never `trainingEligible`, so bench traffic never enters a training set.

**Data handling.** Questions, corpus and vectors contain private chat text, docs and investor rows. They live only in
GCS; this public repo has the code and the summary baseline.
