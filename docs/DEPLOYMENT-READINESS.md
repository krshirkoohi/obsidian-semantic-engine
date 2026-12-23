# Deployment Readiness: Obsidian Semantic Engine v0.3.0

> Prepared with Google Antigravity (Gemini) on branch `feature/r2-tracked-write-delivery`.

This document defines the staging verification plan, macOS and iOS physical device tests, backup procedure, production upgrade steps, rollback plan and release acceptance checklist for v0.3.0. Do not deploy to production or modify personal notes until every gate passes and the owner gives explicit approval.

## 1. Isolated staging environment

Provision staging from a separate directory so staging configuration and credentials never touch the production checkout or live bindings.

### Resource naming

Use distinct `staging` identifiers for every binding:

- Worker name: `obsidian-semantic-engine-staging`
- R2 bucket: `obsidian-semantic-engine-staging-vault` (private, no public access)
- D1 database: `obsidian-semantic-engine-staging`
- KV namespace: `obsidian-semantic-engine-staging-oauth`
- Vectorize index: `obsidian-semantic-engine-staging` (384 dimensions, cosine)
- Synthetic vault name: `OSE Staging Vault`

### Staging checklist

1. Authenticate Wrangler (`npx wrangler login` or scoped `CLOUDFLARE_API_TOKEN`).
2. Audit existing production resources first (read-only) and record their IDs in a private note outside git.
3. Deploy the isolated staging stack with `npm run deploy -- --r2` from a separate staging directory.
4. Set `ENABLE_CHATGPT_WRITES` to `"true"` in the staging config only and redeploy staging.
5. Seed 5 to 10 synthetic Markdown notes (no personal data).
6. Run `npm run smoke -- --write` against staging.
7. Run the automated failure-mode tests against staging (idempotent retries, stale revision rejection, concurrent edits, delete and restore, index convergence).

## 2. Physical device test runbook (macOS and iOS)

Use a fresh synthetic Obsidian vault (`OSE Staging Vault`) on both devices. Install the packaged v0.3.0 plugin from `artifacts/` (`.obsidian/plugins/obsidian-semantic-engine/`). Do not enable iCloud Drive, Obsidian Sync or another sync service on the staging vault.

### Setup

1. Install `main.js`, `manifest.json` and `styles.css` in the staging vault on macOS and iOS.
2. Enter the staging Worker HTTPS URL and staging device sync token on both devices.
3. Enable sync on both devices and confirm both reach `Synced` with identical synthetic notes.

### Scenarios to verify

| # | Scenario | Steps | Expected result |
|---|----------|-------|-----------------|
| 1 | Online AI write to both devices | Write a note via staging MCP `write_note` with a unique `operation_id`. Sync macOS, then iOS. | Both devices receive exact content. `get_write_status` shows `delivery: "acknowledged"` and two distinct device IDs in `applied_devices`. |
| 2 | Offline edit and conflict preservation | Put iOS in Airplane Mode. Edit `Daily.md` on iOS. Append to `Daily.md` via MCP `append_note`. Sync macOS, then reconnect iOS and sync. | macOS applies cleanly. iOS keeps its local edit, writes cloud copy to `Semantic Engine Conflicts/`, and sends a `conflict` receipt. `get_write_status` shows `delivery: "conflict"` with iOS in `conflict_devices` and macOS in `applied_devices`. |
| 3 | Conflict resolution and receipt update | On iOS, run "Resolve current note conflict: use cloud copy" (or keep local copy and sync). | If cloud copy chosen, iOS sends `applied` receipt and `get_write_status` transitions to `acknowledged`. If local copy chosen, new revision uploads and old op becomes `superseded`. |
| 4 | Offline restart persistence | Put iOS in Airplane Mode. Edit a note and delete another note. Force-quit Obsidian on iOS, reopen it, reconnect network and sync. | Offline edit uploads and offline deletion propagates cleanly; persisted `localStorage` baseline and pending deletions survive app restart. |
| 5 | Case-only rename on APFS | On macOS, rename `alpha.md` to `Alpha.md` and sync. Sync iOS. | Sync completes without a 409 deadlock; iOS converges to `Alpha.md`. |
| 6 | Delete, offline edit preservation and restore | Delete a note via MCP `delete_note` while macOS is offline and has edited it. Reconnect macOS. Then restore via MCP `restore_revision`. | macOS preserves its local edit and flags a conflict. After restore, search index converges and returns the restored note. |
| 7 | Search convergence | After edits and deletes, query MCP `search` and `sync_status`. | `sync_status` reaches `remaining: 0` and `errors: []`. Deleted notes do not appear; edited text is searchable. |

## 3. Production backup procedure (before upgrade)

Run all backup steps before changing the production Worker or plugins:

1. **Local vault backup:** Copy the full local Obsidian vault on macOS to a dated private archive outside the vault (e.g. `~/Backups/obsidian-vault-YYYY-MM-DD/`).
2. **R2 bucket export:** Export all objects from the production R2 bucket (`vault/manifest.json`, `vault/revisions/*`, `vault/operations/*`, `vault/receipts/*`) to a dated private backup directory or secondary private bucket. Verify object counts and `vault/manifest.json` readability.
3. **Production config snapshot:** Record the active production Worker name, `PUBLIC_URL`, R2 bucket name, D1 database ID, KV namespace ID, Vectorize index name and current deployed Worker version ID (`npx wrangler deployments list --config <prod-config>`).
4. **D1 schema check:** Verify no new D1 migrations are required for v0.3.0 (v0.3.0 uses the existing `0001_initial.sql` schema).

## 4. Production upgrade procedure

Only proceed after explicit owner approval and completed backups:

1. From the production deployment checkout, verify `wrangler.r2.deploy.json` keeps all live resource IDs and `PUBLIC_URL` unchanged.
2. Deploy the Worker in place without replacing secrets or bindings:
   ```sh
   npx wrangler deploy --config wrangler.r2.deploy.json --keep-vars
   ```
3. Verify `/health` returns `version: "0.3.0"` and `configured: true`.
4. Verify `/api/notes` without auth returns `401`.
5. Call read-only `sync_status` from an existing connected AI client and confirm note count matches pre-upgrade state (276+ notes, 0 errors).
6. Update the Obsidian plugin on macOS first, run a manual sync, and check status.
7. Update the Obsidian plugin on iOS, run a manual sync, and check status.
8. Only if write access is desired: set `ENABLE_CHATGPT_WRITES` to `"true"`, redeploy, and reconnect AI clients with explicit write consent on `/authorize`.

## 5. Rollback plan

If any unexpected behaviour occurs after upgrading:

1. **Immediate write kill-switch:** Set `ENABLE_CHATGPT_WRITES` to `"false"` and redeploy, or revoke OAuth grants if needed. Read and sync continue unaffected.
2. **Worker rollback:** Roll back to the recorded pre-upgrade Worker version using `npx wrangler rollback <version-id> --config wrangler.r2.deploy.json`.
   - Backward compatibility: v0.2.x Workers ignore `manifest.operations`, `vault/operations/*` and `vault/receipts/*`, and continue reading `manifest.heads` and `vault/revisions/*` normally.
3. **Plugin rollback:** Reinstall the previous `main.js` and `manifest.json` from v0.2.1. Existing sync baselines in `localStorage` remain compatible.
4. **Data recovery:** If a specific note revision needs restoration, use `npm run recover -- "<path>" [sha]` or restore from the pre-upgrade R2/local backup.

## 6. Release acceptance checklist

- [x] Independent code review completed and findings addressed.
- [x] Automated tests pass (`npm run check`: 52/52 tests across 5 suites).
- [x] Plugin bundle packaged with SHA-256 checksums (`npm run package`).
- [x] R2 deployment dry run succeeds (`npm run deploy -- --r2 --dry-run`).
- [x] Live Cloudflare infrastructure audited (read-only: `semantic-engine-christmas`, version `82052a99-bee0-41d4-9c14-4ad68244a267`, 276/276 active notes, 0 errors).
- [x] Isolated synthetic staging environment provisioned and smoke-tested (`obsidian-semantic-engine-staging`, version `3047a328-40dc-4a63-8878-62af17e5011d`).
- [x] Staging failure-mode tests passed (OAuth 2.1 + PKCE, idempotent retries, stale/tampered rejection, concurrent writes, conflict-precedence receipts, live search convergence, delete and restore).
- [ ] macOS and iOS physical device tests passed on synthetic vault (`OSE Staging Vault`).
- [ ] Production backup completed and verified.
- [ ] Explicit owner approval obtained before merge or production deployment.
