# Architecture and consistency

The plugin sends Markdown through an authenticated Worker. R2 or a private GitHub repository holds shared revisions; devices keep local working copies. Only the Worker holds a GitHub token when that backend is selected. A singleton Durable Object serialises mirror refreshes. A five-minute schedule catches direct source changes and missed refreshes.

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

Baselines and the device token use Obsidian's per-device local storage. Shared settings contain only the server address and switches. No `.obsidian/` file is uploaded.

## Sync

Compare the last shared baseline with both current copies. A changed copy can replace an unchanged one. Two changed copies produce a conflict. Content equality reconciles an upload whose acknowledgement was lost. Writes use an expected revision: GitHub checks blob SHAs and R2 conditionally commits its manifest with an ETag. Stale edits fail.

Each completed operation saves its baseline. Failure leaves the previous baseline intact. Failed uploads prevent pending remote deletions in that pass, protecting renames. Downloaded changes check local content again before replacement. Remote deletions use Obsidian's local trash.

## Mirror

Read a consistent source snapshot: a GitHub commit, immutable tree and blobs by SHA, or an R2 manifest and immutable revisions. Reject truncated inventories. Ignore symlinks, hidden/excluded paths and non-Markdown files. Case-only filename collisions block sync.

Hide changed notes until the replacement is indexed. Chunk IDs hash the path, source revision and position. Upsert vectors, then atomically replace the note and chunks in D1. Hydrate search hits only through active D1 chunks, so stale vectors cannot return stale text. A garbage-collection table retries old vector deletion. Failed embedding keeps the old revision hidden and reports an error.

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
