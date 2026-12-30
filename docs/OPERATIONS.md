# Operations

## Conflicts

Click the **Semantic Engine** status bar item (or run **Semantic Engine: Show sync status**) to review conflicts and resolve each one directly (**Keep this device**, **Use cloud copy**, or **Restore cloud copy** / **Delete from cloud** for local-delete conflicts). You can also open either the original note or its copy under **Semantic Engine Conflicts** and run the resolve commands from the Command Palette. Every resolution keeps a safety copy before replacing or deleting. Conflict copies are never uploaded.

## Lag, quotas and recovery

Use the plugin's status command, `/setup/diagnostics`, or MCP `sync_status`. Pending notes and errors mean search is incomplete. Check YAML syntax, note sizes, permissions and Cloudflare bindings. Fixed revisions are retried; failed notes also retry on the 15-minute schedule.

For the R2 Durable Object engine, if indexing hits a Cloudflare Free-tier daily quota (such as Workers AI's 10,000 Neurons/day or D1's 100,000 writes/day), the whole index queue pauses durably without consuming retry attempts (`quota_deferred: true`). New source writes and device delivery acknowledgements can still succeed; they do not imply that search has indexed the writes. The next scheduled refresh at or after 00:02 UTC resumes eligible work (two minutes of reset tolerance, with 15-minute scheduled checks); transient rate limits pause for 15 minutes. A restart does not clear the pause. Search and diagnostics read pending work and the current source head from the vault coordinator even if the D1 status write failed. `last_complete` is a historical checkpoint. `complete: false` or `freshness_unknown: true` means search must not be treated as complete; `remaining` counts unacknowledged events, including dead letters, not distinct notes. Older superseded revision events cannot overwrite newer indexed revisions; note, vector and link work is acknowledged only after it commits. Legacy GitHub and R2 manifest engines still use scheduled snapshot retry rather than the durable outbox pause. On the Free plan, Vectorize holds up to 5,000,000 stored dimensions (~13,020 chunks at 384d); monitor `active_chunk_count` and `vectorize_usage_pct` in `/setup/diagnostics`. `get_note` always reads the current source. Empty search results do not establish absence.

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

For legacy snapshot engines, to rebuild the mirror, provision fresh D1 and Vectorize resources together, apply the schema and change both bindings. Keep the same source vault. The next refresh imports it. For the Durable Object engine, replacing the mirror bindings alone does not replay already acknowledged events. Existing index inconsistencies from earlier versions require a separate controlled reconciliation; this quota recovery fix does not reconstruct those events. Do not restore or replace the authoritative vault just to repair its index. Check any replacement before deleting old stores, and do not share stores between two active coordinators.

## Pause and remove

Disable sync on every device before removing the plugin. Local notes remain. Stop cloud processing by disabling/removing the Worker or its schedule. D1, KV and Vectorize can outlive a Worker; remove them separately only after exporting what you need. Revoke the GitHub token if used. Note history remains in the source vault until removed there.
