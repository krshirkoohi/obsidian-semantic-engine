# Deployment Readiness: Obsidian Semantic Engine

This is the current release and handover checklist. Do not deploy to a live personal vault, modify personal notes or delete test resources without the owner's explicit approval.

## Automated gates

- [ ] `npm ci`
- [ ] `npm run check` (typecheck, tests and build)
- [ ] `npm run deploy -- --dry-run`
- [ ] `npm run deploy -- --r2 --dry-run`
- [ ] `npm run package`
- [ ] Confirm package, manifest, shared app version, changelog and release tag agree.
- [ ] Confirm no tracked file contains a real owner name, vault name, token, password or personal note content.

## Fresh-install acceptance

Use synthetic data only, in a new isolated deployment, with production untouched.

- [ ] Deploy from the public Deploy to Cloudflare button.
- [ ] If Cloudflare asks, Vectorize dimensions are 384 and metric is cosine.
- [ ] Deploy secret fields are explained; placeholder secrets fail closed and `/setup` seals real credentials.
- [ ] `/setup` refuses to seal without the `SETUP_CLAIM_TOKEN` claim code (locked page when the secret is missing; 403 for a wrong code), and the deploy log prints a generated claim code when none was set.
- [ ] First search answer arrives within 10 minutes of clicking deploy.
- [ ] Pairing link and QR contain a generated device token, never a placeholder.
- [ ] Markdown, plain text and Apple Notes HTML import work.
- [ ] PDF and other binary files are rejected by setup import and never appear in search as raw text.
- [ ] Authenticated attachment PUT and GET return identical bytes and hash; unauthenticated requests return 401.
- [ ] Updates show installed version, latest version and plain-English changelog, with honest offline fallback.
- [ ] Support Mode starts off, shows active state when enabled, diagnostics contain counts only (including Vectorize chunk usage and quota status), and revoke works immediately.
- [ ] OAuth revocation from `/setup` immediately invalidates existing MCP access and refresh tokens.
- [ ] Cloudflare Free-tier guardrails checked: Vectorize chunk count below 13,020 (~5M dims), daily R2 backups bounded to latest 14, and Cloudflare Dashboard Spending Limits / Budget Alerts configured.
- [ ] Record exact errors, timing and cleanup list. Do not delete test resources without owner approval.

## Physical device acceptance

Use a synthetic vault on Mac and iPhone. Do not enable iCloud Drive, Obsidian Sync or another sync service on the same vault.

- [ ] iPhone opens the vault cleanly on the current plugin version.
- [ ] Offline edit on iPhone syncs after reconnect.
- [ ] Offline edit on Mac syncs after reconnect.
- [ ] Simultaneous edits to the same note preserve both copies as a conflict.
- [ ] PDF or image attachment syncs Mac to iPhone and iPhone to Mac.
- [ ] Deletion propagates as a soft tombstone and the prior revision remains recoverable.
- [ ] Close the delta-sync issue only after these physical tests pass.

## Live deployment safety

- [ ] Record current Worker version, bindings and rollback target before upgrading.
- [ ] Confirm backups exist outside the live bucket as well as daily R2 snapshots.
- [ ] Audit Cloudflare usage, billing, R2 storage and retention before handover.
- [ ] Upgrade in place without replacing secrets, bucket, D1, KV, Vectorize or Durable Object bindings.
- [ ] Verify `/health`, unauthenticated 401 responses and read-only `sync_status` after upgrade.
- [ ] Roll back the Worker version if health fails; do not erase immutable R2 revisions.

## Handover

- [ ] Provision an isolated deployment in the recipient's own Cloudflare account.
- [ ] Recipient seals their own Owner Password and pairs their own devices.
- [ ] Maintainer has no standing access to recipient notes.
- [ ] Support Mode is off by default and revocable.
- [ ] One-page plain-English handover explains daily use, conflicts, updates, costs and what never to share.
