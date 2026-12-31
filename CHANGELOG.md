# Changelog

Plain-English summary of each release.

## 0.4.3

- **Free-tier write budgets, backup retention & security hardening:** Added an 80k D1 daily write budget, `sha`-based skipping of unchanged revisions, quiet zero-write idle runs, bounded Durable Object journal compaction (5k rows/run), automatic 14-snapshot R2 backup pruning, deep-subheading chunk coalescing to reduce Vectorize usage, one-click OAuth connection revocation in `/setup`, and zero `npm audit` vulnerabilities.
- **Delivery receipts no longer sweep the whole vault:** With delta sync on, the plugin skips the per-operation receipt sweep, since the device cursor already proves delivery; operation status now counts a device whose cursor has passed the operation as delivered (`cursor_devices`). Without delta sync, the queue is read by `(seq, op_id)` from a per-device last-receipt mark instead of `OFFSET` (`/api/deliveries?after_seq=&after_id=`; older servers still get offset paging). The vault coordinator adds an `operations(seq, op_id)` index through a versioned, additive Durable Object schema migration (`schema_version` 2 in `/stats`), and daily maintenance prunes receipts for superseded operations.
- **Concurrent edits from other devices are no longer skipped:** After a push the cursor stays where the last pull left it instead of jumping to the device's own sequence number, so edits another device committed during the push are pulled on the next sync. Replayed own events are no-ops.
- **Push batches sized by bytes:** The plugin builds push batches of up to about 450 KB of serialized JSON (and at most 20 operations); a larger note is sent alone. The server's push body cap now admits a single maximum-size note in the worst JSON-escaping case and advertises `max_push_bytes`. A `413` is a per-note error (the note stays queued locally) instead of an endless retry, notes over 256 KB are flagged before upload, and the status line says "too large to sync" or "Server busy" instead of "Waiting for connection".
- **Quota and outage errors no longer dead-letter notes:** Building on the quota deferral from #17, 5xx errors are now deferred for 15 minutes like rate limits, without spending any of a note's five attempts. `POST /api/index/retry` (device sync token) re-queues dead-lettered notes, the plugin's status window has a matching "Retry failed notes" button, and `mirrorStatus` reports `dead_letter_count` (the quota deferral itself shows as `sync.quota_deferred` and `next_retry_at`).
- **Search index never goes back to an older revision:** Index queue rows are one per change, so an older failed change could be retried after a newer one succeeded and re-index stale text or bring back a deleted note. Each new change now removes older queued rows for its path (and a rename's old path), dead letters included, while keeping their effect on any other path, and the mirror skips any queued item that a later commit to the same path has overtaken.
- **History and restore work after a rename:** Note history, `get_note_revision`/`list_note_revisions` and `restore_revision` no longer fail with "Invalid history chain" once a note has been renamed. A rename's first revision now records the source path (`old_path`), and revisions written before this release follow the rename through the coordinator's journal or operation records. History versions include the `path` each revision lived at, and revision reads return `revision_path`.
- **Safer rebuild from a backup snapshot:** Before anything is replaced, every R2 object the snapshot needs, now including attachment blobs, is verified in pages of 39 per request (inside the Workers Free subrequest limit), continuing on Durable Object alarms; `GET /api/backup/rebuild/status` and `POST /api/backup/rebuild/continue` report and drive it. After a rebuild the head moves past every sequence number the vault or a device has seen and `min_retained_seq` is set to it, so every device re-reads a full snapshot instead of skipping changes, and index deletes are queued for paths the search mirror holds that the snapshot lacks. The plugin also re-reads a snapshot if the server's head is ever behind its cursor. `POST /api/backup/rebuild` responses now include `snapshot_head_seq` alongside the new `head_seq`, and return `rebuilt: false` with progress while a large snapshot is still being verified.
- **First-run setup needs a claim code:** An unconfigured one-click deployment can no longer be sealed by whoever reaches `/setup` first. Sealing requires the `SETUP_CLAIM_TOKEN` Worker secret, entered on the setup page, and the seal is decided atomically by a Durable Object instead of a KV read-then-write. `npm run cf:deploy` creates and prints a claim code when an unconfigured Worker has none (or only a placeholder). Deployments that are already sealed, or configured with Wrangler secrets, are unaffected and need no claim code.
- **Cheaper link resolution and status:** New D1 migration `0003_link_lookup_index.sql` adds an indexed `notes.basename` column (a virtual generated column, so existing rows are covered) and a trigger-maintained `note_aliases` table backfilled from existing notes. Link resolution uses these indexed lookups instead of `LIKE '%…%'` full scans, falling back to the old query if the migration has not been applied yet. Active-note and chunk counts are kept as running totals in `state`, updated in the same D1 transaction as each change and recalibrated once per UTC day, instead of `COUNT(*)` on every search, status call and idle run.

## 0.4.2

- **Safer setup import:** The browser wizard and server now accept only Markdown, plain text and HTML note exports. PDFs and other binary files are rejected instead of being indexed as raw text. Sync PDFs and images through Obsidian attachments instead, where only filename and type are searchable.
- **Clearer first-run setup:** The generated Owner Password is masked by default with a show control, the configured vault name carries into setup, diagnostics report the current vault engine and attachment counts, and stale 5,000-note wording is removed from the Durable Object path.
- **Handover documentation refresh:** README and setup, architecture, security, operations, install, R2, deployment and verification docs now describe delta sync, attachment sync, current limits, Vectorize 384/cosine and deploy secret fields accurately.

## 0.4.1

- **iOS / mobile startup crash fix:** Defer vault file-event registration (`create`, `modify`, `delete`, `rename`) until after `workspace.onLayoutReady` so Obsidian's startup file-indexing scan no longer floods IndexedDB with thousands of concurrent state writes on mobile.
- **Non-blocking startup & IndexedDB hardening:** Load IndexedDB state asynchronously without blocking `onload()`, debounce event-triggered checkpoints (500 ms), reuse a single IndexedDB connection, and add `onblocked` and timeout fallbacks for iOS WKWebView.

## 0.4.0

- **Scalable cursor-based delta sync (`VaultCoordinator` SQLite DO):** Replaced the monolithic R2 manifest and 5,000-note cap with a per-vault SQLite Durable Object, ordered change journal, Free-Tier-bounded delta pull/push (max 20 ops/batch), consistent snapshot recovery (`410 Gone`), and tenant-scoped keys.
- **Offline-first IndexedDB plugin & fast-path PDF/image sync:** Moved note and attachment sync state off `localStorage` onto IndexedDB, added calm offline change queueing with automatic sync on reconnect, and added zero-disk-read `mtime`/`size` fast-paths for both Markdown notes and PDF/image attachments (with visible >10 MB skip notices).
- **Incremental indexing & automated daily R2 backups:** Replaced full-vault mirror scans and global wikilink rebuilds with a durable indexing outbox (5-retry cap), eliminated duplicate full-note text in D1 (R2-backed `fetch`/`get_context`), and added automated daily checksummed R2 backup snapshots plus 1-command DO-from-R2 rebuild recovery.
- **OAuth write consent metadata fix (#10):** Removed read-only `requiredScopes` from protected-resource metadata so `/authorize` consent manages read-only vs read-write scopes cleanly across token refreshes.
- **Configurable search retrieval modes (`hybrid`, `semantic`, `keyword`) & diagnostics:** Added optional `mode` parameter to MCP `search` (defaulting to `hybrid` for backwards compatibility), per-method timings, raw keyword/semantic scores and ranks, candidate counts, explicit fallback reasons and SQL date/path pushdown for filtered queries.
- **One-click Cloudflare setup:** Deploy straight from GitHub with a single "Deploy to Cloudflare" button, automatic database migrations and no terminal required.
- **Built-in browser setup wizard (`/setup`):** Seal your private password, pair Mac and iPhone by QR code, import existing Markdown or Apple Notes exports, connect ChatGPT and run your first search in under ten minutes.
- **One-click updates with safety net:** Check your current version and plain-English release notes inside Obsidian and `/setup`. Plugin updates verify checksums and back up previous files before applying; server updates back up your vault manifest, run migrations automatically and roll back if the health check fails.
- **Privacy and cost guardrails:** Zero note content telemetry, opt-in revocable Support Mode (diagnostics without note titles, paths or content) and Cloudflare Free-tier defaults with clear warnings before anything billable is enabled.

## 0.3.1

- **Commuter and voice-dictation reliability:** Tunnel drops and captive Wi-Fi sign-in pages no longer create false conflicts; simultaneous edits to different notes merge cleanly; iOS/macOS accented filenames and case-only renames work reliably.
- **Everyday Use Guide:** Added a short, plain-English guide (`docs/DAILY-USE.md`) for daily syncing and conflict resolution.
- **In-plugin conflict controls:** Resolve conflicts directly from the status modal with automatic safety backups.

## 0.3.0

- **Cloudflare R2 storage and tracked AI writes:** Store note history in private R2 storage with idempotent AI writes, revision history inspection and device delivery receipts.

## 0.2.1

- **Native OAuth 2.1 for ChatGPT:** Browser consent flow with read-only access by default and optional explicit write permission.
