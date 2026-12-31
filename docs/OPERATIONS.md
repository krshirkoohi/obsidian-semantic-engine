# Operations

## Conflicts

Click the **Semantic Engine** status bar item (or run **Semantic Engine: Show sync status**) to review conflicts and resolve each one directly (**Keep this device**, **Use cloud copy**, or **Restore cloud copy** / **Delete from cloud** for local-delete conflicts). You can also open either the original note or its copy under **Semantic Engine Conflicts** and run the resolve commands from the Command Palette. Every resolution keeps a safety copy before replacing or deleting. Conflict copies are never uploaded.

## Lag, quotas and recovery

Use the plugin's status command, `/setup/diagnostics`, or MCP `sync_status`. Pending notes and errors mean search is incomplete. Check YAML syntax, note sizes, permissions and Cloudflare bindings. Fixed revisions are retried; failed notes also retry on the 15-minute schedule.

If bulk indexing hits a Cloudflare Free-tier daily quota (such as Workers AI's 10,000 Neurons/day or D1's 100,000 writes/day), indexing pauses automatically without dead-lettering notes (`quota_deferred: true`) and resumes after `00:00 UTC`. On the Free plan, Vectorize holds up to 5,000,000 stored dimensions (~13,020 chunks at 384d); monitor `active_chunk_count` and `vectorize_usage_pct` in `/setup/diagnostics`. `get_note` always reads the current source. Empty search results do not establish absence.

To prevent unexpected overages on usage-based services (especially R2, which requires a payment method on file and bills automatically above 10 GB/month), configure account-level **Spending Limits** and **Budget Alerts** under *Cloudflare Dashboard → Manage Account → Billing → Billable Usage*.

## Token rotation

Use the existing generated config for your backend (for R2, substitute `wrangler.r2.deploy.json` below). Rotate the GitHub token only when using GitHub.

```bash
npx wrangler secret put SYNC_TOKEN --config wrangler.deploy.json
npx wrangler secret put OWNER_PASSWORD --config wrangler.deploy.json
npx wrangler secret put GITHUB_TOKEN --config wrangler.deploy.json
```

Use independent random secrets for the first two. Update devices and the private credentials file so a later installer run does not restore old values. Owner-password rotation does not revoke OAuth grants.

Disconnect through the MCP client to request revocation where supported, or sign in to `/setup` with your Owner Password and click **Revoke All OAuth Connections** (which calls `POST /setup/revoke-oauth` to delete all active OAuth grants and access/refresh tokens in `OAUTH_KV` immediately without touching your sealed configuration). As a nuclear fallback, you can also replace the deployment's dedicated `OAUTH_KV` namespace and redeploy; all clients must reconnect. Remove an old namespace only after confirming it is unused.

## Backups and rebuilds

Keep a separate backup of the private source vault (R2 bucket or GitHub repository) against account loss. For R2 deployments, run:

```bash
npm run backup
# Include full historical revision chains as well as active heads:
npm run backup -- --all-history
```

For legacy manifest deployments, this downloads `vault/manifest.json` and revision objects into a private `~/Backups/<bucket>-YYYY-MM-DD/` folder, verifies every revision's SHA-256 digest and exports all active notes as plain Markdown under `notes/`. Durable Object deployments also create daily checksummed R2 backup snapshots automatically and prune older snapshots beyond the latest 14 (while compacting expired journal and operation records) to keep R2 storage bounded; keep an independent bucket or account-level backup as well, because snapshots in the same bucket do not protect against bucket or account loss.

To restore the vault coordinator from a daily R2 snapshot, call `POST /api/backup/rebuild` with `{"key": "<snapshot key>"}` and the device sync token. Nothing is replaced until every note revision and attachment blob the snapshot needs has been verified in R2. Small vaults finish in that request (`rebuilt: true`); larger ones return `rebuilt: false` with `verified`/`total` and continue in pages of 39 objects on Durable Object alarms, so no request exceeds the Workers Free subrequest limit. Check `GET /api/backup/rebuild/status` (`status`: `verifying`, `failed` with `error`, or `idle` with the `last` result) and nudge it with `POST /api/backup/rebuild/continue` if needed. A missing or corrupt object fails the rebuild and leaves the current state untouched. Changes committed while a rebuild is still verifying are replaced along with everything else, so pause devices first. After a rebuild the head sequence moves past everything devices have seen and older cursors expire, so every device re-reads a full snapshot on its next sync; notes the search mirror held that are not in the snapshot are removed from the index on the next mirror run.

To rebuild the mirror, provision fresh D1 and Vectorize resources together, apply the schema and change both bindings. Keep the same source vault. The next refresh imports it. Check the replacement before deleting old stores, and do not share stores between two active coordinators.

## Pause and remove

Disable sync on every device before removing the plugin. Local notes remain. Stop cloud processing by disabling/removing the Worker or its schedule. D1, KV and Vectorize can outlive a Worker; remove them separately only after exporting what you need. Revoke the GitHub token if used. Note history remains in the source vault until removed there.
