# Changelog

Plain-English summary of each release.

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
