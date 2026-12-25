# Architecture and consistency

The plugin sends Markdown and lightweight attachments through an authenticated Worker. On the recommended R2 deployment, immutable revisions and attachments live in R2, while a per-vault `VaultCoordinator` SQLite Durable Object holds active heads, the ordered change journal, device cursors, idempotent operation records and the indexing outbox. A `MirrorCoordinator` serialises search-index refreshes. A 15-minute schedule catches missed work and runs maintenance. Legacy R2 manifest and private GitHub backends remain available for existing deployments; only the Worker holds a GitHub token when that backend is selected.

```mermaid
erDiagram
  NOTE ||--o{ CHUNK : contains
  NOTE ||--o{ RAW_LINK : mentions
  NOTE ||--o{ LINK : resolves
  CHUNK ||--o| VECTOR : embeds
  DEVICE ||--o{ BASELINE : remembers
  NOTE ||--o{ BASELINE : versions
  NOTE {
    string path PK
    string github_sha
    string source_commit
    string properties_json
    string event_date
    string indexed_at
    boolean active
  }
  CHUNK {
    string id PK
    string note_path FK
    string heading
    int line_start
    int line_end
  }
  BASELINE {
    string note_path
    string github_sha
    string local_content_hash
  }
```

Sync state uses IndexedDB on the device, with legacy local-storage fallback where needed. The device token stays in per-device storage, not shared vault settings. Shared settings contain only the server address and switches. No `.obsidian/` file is uploaded.

## Sync

On the R2 Durable Object engine, devices pull ordered delta events by cursor and push bounded batches of operations. Writes are idempotent, check the expected revision, and publish the immutable R2 object before committing the new head in SQLite. Deletions are soft tombstones; immutable revisions are retained. A stale cursor returns `410 Gone` and the plugin recovers through snapshot plus delta.

Compare the last shared baseline with both current copies. A changed copy can replace an unchanged one. Two changed copies produce a conflict. Content equality reconciles an upload whose acknowledgement was lost. Legacy GitHub writes check blob SHAs; legacy R2 manifest writes conditionally commit with an ETag. Stale edits fail.

Each completed operation saves its baseline. Failure leaves the previous baseline intact. Failed uploads prevent pending remote deletions in that pass, protecting renames. Downloaded changes check local content again before replacement. Remote deletions use Obsidian's local trash.

## Mirror

Read a consistent source snapshot: Durable Object active heads backed by immutable R2 revisions, a legacy R2 manifest, or a GitHub commit with immutable tree and blobs by SHA. Reject truncated inventories. Ignore symlinks and hidden/excluded paths. Supported attachments are indexed by filename and type only. Case-only filename collisions block sync.

The indexing outbox drains in bounded passes with a five-retry cap. A new change to a path replaces older queued work for that path (and a rename's old path), and the mirror skips any item a later commit to the same path has overtaken, so a retry never re-applies an older revision. Chunk IDs hash the path, source revision and position. Upsert vectors, then atomically replace the note metadata and chunks in D1. Full note bodies are fetched from R2 for exact reads and context rather than duplicated as a second source of truth. Hydrate search hits only through active D1 chunks, so stale vectors cannot return stale text. A garbage-collection table retries old vector deletion. Failed embedding reports an error and leaves the note pending or dead-lettered after retries. Quota exhaustion (deferred until the 00:00 UTC reset) and rate-limit or 5xx errors (deferred 15 minutes) do not count as attempts. `POST /api/index/retry` re-queues dead-lettered notes and releases deferrals, and `/api/status` reports `dead_letter_count`. Link resolution looks up candidates through the indexed `notes.basename` column and the `note_aliases` table (migration 0003), and note/chunk totals are running counts in `state` rather than `COUNT(*)` per request.

Batches handle at most eight notes and stop starting new notes after 20 seconds. Remaining work schedules an alarm; an all-error batch waits for the scheduled retry. Vectorize mutations are asynchronous, so completed D1 ingestion can briefly precede semantic visibility. Lexical retrieval remains available for indexed notes.

Keep one D1/Vectorize pair and one coordinator namespace per deployment. Do not point two coordinators at the same stores. Rebuild D1 and Vectorize together if replacing the mirror.

## Retrieval

FTS indexes content, paths, headings and frontmatter. Embeddings include a bounded title/heading/metadata prefix. `search` supports three explicit retrieval modes via the optional `mode` parameter:

- `hybrid` (default): combines FTS5 keyword matches and Vectorize semantic matches via Reciprocal Rank Fusion (`1 / (60 + rank)`), with explicit fallback diagnostics if semantic retrieval is unavailable.
- `semantic`: runs Vectorize similarity exclusively without invoking FTS5, ranking by cosine similarity. Never silently falls back to keyword search.
- `keyword`: runs FTS5 BM25 matching exclusively without invoking Workers AI or Vectorize.

Every search response includes a `diagnostics` block (requested/executed mode, total and per-method timings, candidate counts before fusion, after hydration and after filters, per-method status distinguishing `unavailable` from `zero_results`, fallback reason and retrieval errors) plus per-result `rank`, `combined_score`, `keyword_score`, `keyword_rank`, `semantic_score`, `semantic_rank` and `matched_by`. When date/path/tag filters are active, SQL predicates are pushed down into FTS5 and Vectorize requests a wider `topK: 100` to reduce post-filter starvation.

Links resolve through paths and unique aliases; ambiguous titles are omitted.

Connectivity does not establish authority or truth. Dates come from explicit frontmatter or daily-note filenames. Renames change note and chunk IDs; Both backends retain history. Dense text may exceed the embedding model's token window despite the character limit; exact reads and lexical search retain the full source.
