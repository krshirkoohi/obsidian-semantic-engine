# 10-Minute Non-Developer Onboarding & Acceptance Guide

This guide walks a non-developer owner from a fresh Cloudflare account to their first ChatGPT answer over imported notes, and then a one-click update — with **no terminal**, **no git knowledge**, and **zero maintainer access** to their notes.

## Part 1: One-click first deploy (~3 minutes)

1. Click the **Deploy to Cloudflare** button in [README.md](../README.md).
2. Sign in to (or create) your own Cloudflare account and connect GitHub when prompted so Cloudflare can create your private fork and enable automatic updates.
3. Choose a deployment name (for example `kourosh-notes`) and set the deploy command to `npm run cf:deploy` (if not pre-filled).
4. Click **Create and Deploy**. Cloudflare automatically creates your private Worker, R2 bucket, D1 database, KV namespace and Vectorize index, runs the database schema migration, and starts your server.

## Part 2: Guided Browser Wizard (~5 minutes)

Open your newly deployed URL (`https://<your-name>.<your-subdomain>.workers.dev`). It automatically opens **`/setup`**:

1. **Step 1 — Seal your private vault:** Name your vault, save the generated 32+ character Owner Password in your password manager, and click **Seal & Activate Private Vault**. Your credentials stay solely in your own Cloudflare account.
2. **Step 2 — Pair Obsidian (Desktop & iPhone):**
   - Install the Obsidian Semantic Engine plugin from GitHub Releases (or BRAT).
   - On Mac/Windows, click **Open in Obsidian** and approve the pairing prompt.
   - On iPhone/iPad, scan the QR code shown in `/setup` with your camera.
3. **Step 3 — Import existing notes (including Apple Notes):**
   - **Direct browser import:** Export Apple Notes as HTML or Markdown (using the free *Exporter* app or Obsidian's *Importer* plugin), then select the exported `.html`, `.md` or `.txt` files right inside Step 3 of `/setup`. The wizard converts Apple Notes HTML to clean Markdown and uploads directly into your R2 vault.
4. **Step 4 — Connect ChatGPT:**
   - Copy the private `/mcp` URL shown in Step 4 and paste it into ChatGPT (**Settings → Connectors / Apps → Add custom MCP server**).
   - Sign in with your Owner Password (read-only search is enabled by default).
5. **Step 5 — Ask your first semantic question:**
   - Type a question in Step 5 of `/setup` (or in ChatGPT) and confirm it returns passages and citations from your imported notes.

## Part 3: One-click updates with backup and rollback (~1 minute)

- **Version visibility:** Both `/setup` and **Obsidian → Settings → Semantic Engine → Updates & Guided Setup** display your current version, latest stable release, and a plain-English changelog.
- **Updating the Obsidian plugin:** Click **Check now** → **Update plugin** in Obsidian settings. The plugin verifies SHA-256 checksums, backs up your current plugin files to `.backup/`, applies the update, and automatically rolls back if any write fails.
- **Updating the Cloudflare server:**
  - Click **Update Server Now** in `/setup` (if a Cloudflare Deploy Hook is attached), or open your forked repo's **Actions → Update Semantic Engine (Stable) → Run workflow** (or enable weekly `AUTO_UPDATE_STABLE=true`).
  - `npm run cf:deploy` automatically backs up `vault/manifest.json` to `vault/backups/` in R2, runs D1 migrations, deploys, checks `/health`, and rolls back automatically to the previous Worker version if `/health` fails.

## Part 4: Privacy boundary & Cost guardrails

- **Privacy:** Zero telemetry containing note content. Maintainers have zero access by default. If you ever need help, enable **Support Mode** in `/setup` for a 60-minute, immediately revocable diagnostic bundle containing only health metrics and error categories (never note content, titles, paths or secrets).
- **Cost guardrails:** Defaults stay inside Cloudflare's Free Tier for a personal vault (15-minute catch-up cron, read-only ChatGPT by default, 5,000-note limit, 256 KiB per note, 10 MiB lightweight attachments, no videos). Both `/setup` and the docs warn before enabling anything billable.
- **If you see D1 daily write limit (`code 7500`):** Cloudflare's Free Tier allows 100,000 D1 row writes per day across your account. If an install or large initial import hits `code 7500`, wait until `00:00 UTC` for the free limit to reset, or upgrade to **Cloudflare Workers Paid ($5/month)** in your Cloudflare dashboard and re-run deploy.
