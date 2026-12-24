# Obsidian Semantic Engine

**Version 0.3.1:** a self-hosted, single-owner knowledge base for Obsidian and MCP-compatible AI clients. Choose Cloudflare R2 (with tracked AI writes, device receipts and revision recovery) or the original private GitHub backend.

Search your Obsidian notes by meaning from ChatGPT, Claude, Codex and other compatible clients. Follow note links and read current revisions. Keep Markdown in private cloud storage with a derived search index on your Cloudflare account.

This repository contains an Obsidian desktop/mobile plugin, a Cloudflare Worker, an OAuth-protected MCP server, deployment scripts and automated tests. It is an independent plugin, not an Obsidian or OpenAI product.

The R2 deployment, tracked MCP writes, revision recovery and native OAuth connection are verified live on Cloudflare. See [write delivery](docs/WRITE-DELIVERY.md) and [verification](docs/VERIFICATION.md).

## Start here (Coming from Apple Notes? No coding needed)

Your notes, photos and PDFs live in **your own private Cloudflare account** (think of Cloudflare as your own private iCloud locker where only you hold the keys, and ChatGPT can search your notes privately).

- **Option 1 — Let an AI agent set it up for you (easiest):** Open [Moving from Apple Notes (Beginner Guide)](docs/APPLE-NOTES-START.md) and paste the single setup prompt into **Muse**, **Hark Pro**, **ChatGPT Agent** or **Claude**. It walks you through creating a free Cloudflare account, deploying, importing Apple Notes + photos/PDFs, pairing your iPhone by QR, and connecting ChatGPT.
- **Option 2 — One-click Deploy to Cloudflare (zero terminal, ~10 minutes):**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/krshirkoohi/obsidian-semantic-engine)

Click the button above, then open your new `workers.dev` link to follow the 4-step `/setup` wizard. See [Moving from Apple Notes](docs/APPLE-NOTES-START.md), [10-minute onboarding & updates](docs/ONBOARDING.md) and [Everyday Use Guide](docs/DAILY-USE.md).

- **Local desktop wizard / Setup MCP (optional):** [Guided Setup Wizard & Setup MCP](docs/GUIDED-SETUP.md) (`npm run setup` or `Install Semantic Engine.command`).
- **Anyone receiving a configured server:** [Install in Obsidian](docs/INSTALL.md), then [Connect ChatGPT](docs/CHATGPT.md).
- **Manual / CLI server setup:** [Cloudflare R2 setup](docs/R2.md) or [private GitHub setup](docs/DEPLOY.md).
- **Download:** [GitHub releases](https://github.com/krshirkoohi/obsidian-semantic-engine/releases), including the three Obsidian plugin files, an installation ZIP and checksums. For an unreleased version, build the ZIP locally.
- **Develop:** `npm ci && npm run check && npm run deploy -- --dry-run` using Node.js 24.

```mermaid
flowchart TD
  O["Obsidian devices"] <-->|"Device token and revision checks"| W["Cloudflare Worker"]
  W <-->|"Markdown and history"| G["Private R2 or GitHub vault"]
  G -->|"Snapshot import"| M["D1, Vectorize and Workers AI"]
  C["AI clients"] <-->|"OAuth and MCP"| W
  W <-->|"Search and source passages"| M
```

The code repository and each owner's private vault are separate. R2 or GitHub holds shared note revisions. Obsidian holds local working copies. D1 and Vectorize hold a derived index.

## Capabilities

| Feature | Behaviour |
|---|---|
| Sync | Markdown creates, edits, deletes and file/folder renames; local changes survive offline periods. |
| Conflicts | Keeps the local note and saves the remote copy. Does not guess which edit wins. |
| Search | Workers AI embeddings plus D1 FTS5, combined by reciprocal rank fusion. |
| Structure | YAML properties, tags, aliases, headings, source lines, wikilinks, Markdown links and backlinks. |
| Dates | Explicit `date: YYYY-MM-DD` or daily-note filename, not file modification time. |
| Citations | Revision-aware source citations; immutable GitHub commit URLs on the GitHub backend; native Obsidian links. |
| ChatGPT | OAuth 2.1, PKCE, consent, expiring tokens and refresh. Read access by default. |
| Optional writes | Deployment setting plus explicit consent; every change checks the current source revision. |
| Recovery | Serial mirror refreshes, bounded batches, retry alarms, a five-minute catch-up schedule and stale-vector filtering. |

## Boundaries

- **Notes + lightweight attachments (up to 10 MiB each):** Markdown notes (up to 256 KiB) plus photos, PDFs, short audio memos, Canvas and Office documents (up to 10 MiB) sync safely across devices via R2. For attachments, only the filename and file type retrieval hint are indexed; binary contents are never read or sent to AI.
- **Videos stay local:** Keep video files (`.mp4`, `.mov`) and large media libraries in Apple Photos or cloud drive so your vault stays fast and inside Cloudflare's free 10 GB R2 tier. Hidden folders, `Private/`, `Templates/` and `Semantic Engine Conflicts/` stay strictly local.
- Mobile sync runs while Obsidian is open. Cloudflare remains available when devices sleep.
- Use one sync system for these notes. Other services rewriting the same files can cause conflicts.
- An empty new device downloads notes; it never requests deletion of the remote vault.
- Deletions made while this plugin is closed are not observed and are restored from the cloud vault. Delete again with the plugin active to propagate them.
- Search is eventually consistent. `get_note` reads the current source; `sync_status` reports indexed coverage.
- Protective limits are 5,000 notes and 256 KiB per note. These are limits, not performance guarantees. Provider quotas still apply.
- Embeddings use the English `@cf/baai/bge-small-en-v1.5` model, 384 dimensions. Unicode is preserved; lexical search also supports it.

## Build and verify

```bash
npm ci
npm run check
npm run deploy -- --dry-run
npm run package
```

Tests cover parsing, cross-device sync and workerd integration. GitHub and AI/Vectorize use controlled fixtures; D1, KV, OAuth, Durable Objects and MCP run in Cloudflare's local runtime. The official MCP client checks the protocol. `npm run smoke -- --write` checks a deployed service with a temporary, test-only note.

The plugin uses Obsidian's vault API and `requestUrl`. It does not use Node.js, Electron, shell commands or a local server. See [security](SECURITY.md), [operations](docs/OPERATIONS.md) and [architecture](docs/ARCHITECTURE.md).

The design adapts [Tana Semantic Engine](https://github.com/krshirkoohi/tana-context-mask)'s semantic-plus-graph approach to Markdown and revision-aware cloud storage. This implementation is written for Obsidian and does not call Tana.

Licensed under [MIT](LICENSE).

### Tracked AI writes (R2)

See [write delivery and recovery](docs/WRITE-DELIVERY.md) for idempotent MCP writes, device receipts, and deployment checks.
