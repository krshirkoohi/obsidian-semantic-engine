# Changelog

Plain-English summary of each release.

## 0.4.0 (Upcoming)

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
