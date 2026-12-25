# Security and privacy

Included Markdown and supported attachments go to a private Cloudflare R2 bucket, or Markdown goes to a private GitHub repository on the legacy backend. Cloudflare D1 holds search chunks and metadata; Workers AI processes note text into embeddings; Vectorize stores them. Attachment binary contents are not indexed or sent for embedding; only filename and type are searchable. Connected AI clients receive tool results. This is not end-to-end encrypted processing: these providers and account owners are within the trust boundary.

One deployment serves one vault. Every authorised reader can access all included notes. Use separate deployments for unrelated users.

## Credentials

- `GITHUB_TOKEN`: fine-grained, private notes repository only, Contents read/write. Worker secret only.
- `SYNC_TOKEN`: independent random 32-byte device credential, authorising sync reads/writes.
- `OWNER_PASSWORD`: a separate random 32-byte password used to grant OAuth connections.
- OAuth tokens: issued and verified by the maintained Cloudflare provider, bound to the MCP resource. The application enforces scopes; writes require deployment permission and consent.

The installer excludes private credentials from Git. URLs and distributable plugins contain no secrets. The device token uses per-device plugin storage, not an OS keychain. Software with access to the device profile, including other trusted community plugins, can access it.

## Controls

All `/api/*` routes require a device token; MCP requires verified OAuth. Missing configuration fails closed. Old unauthenticated SSE/message routes are absent. The server accepts no arbitrary URL, SQL or shell command from notes/tools.

Consent uses a browser-bound, one-use handle and secure cookie. POSTs require the configured origin (including `/setup/*` state-changing routes). Client names and domains are escaped. Connection attempts, OAuth token exchanges, setup sealing, and failed `/api/*` or `/support/diagnostics` auth attempts are rate-limited with an in-isolate fast path to protect D1 write quotas; responses disable caching and framing. GitHub redirects are not followed with credentials.

Only safe relative paths are eligible. Hidden folders, reserved filesystem names, symlinks, excluded paths and conflict copies are omitted. Setup import accepts only Markdown, plain text and HTML note exports and rejects binary files. Attachment sync accepts supported lightweight file types up to 10 MiB and indexes metadata only. Writes check revisions. Request and note sizes are bounded. Stale vector hits must resolve to an active D1 chunk.

## Limits

Exclusions and deletion do not erase previous R2 revisions or Git history, provider backups or tool results. Use provider data-removal procedures when necessary.

Rotating the owner password prevents new connections with that password but does not revoke existing OAuth grants. Revoke individual or all OAuth grants immediately from `/setup` (**Revoke All OAuth Connections**), which deletes active OAuth grants and access/refresh tokens while preserving your vault configuration. Rotating the device token disconnects devices using it. Setting `ENABLE_CHATGPT_WRITES=false` suppresses write tools even for an earlier write-authorised token.

Notes can contain prompt injection. They are returned as data, with client instructions to treat them accordingly. This is not a guarantee that every AI client ignores malicious text. Prefer read-only access where writes are unnecessary.

Never disclose private notes or tokens in public issues. Use an available private GitHub reporting channel, or request a private contact without publishing exploit details.

## First-run setup claim

A one-click deployment starts unconfigured until its owner seals it at `/setup`. Sealing requires the deployment's `SETUP_CLAIM_TOKEN` Worker secret (set in the deploy form, in the dashboard, or generated and printed once by `npm run cf:deploy`), compared in constant time and rate-limited, so finding the URL first is not enough to take over a new deployment. Only one seal can win: a Durable Object records the seal atomically before it is copied to KV. Deployments that are already sealed, or configured with Wrangler secrets (`OWNER_PASSWORD`, `SYNC_TOKEN`, `PUBLIC_URL`), never use the claim code. The code is useless once the vault is sealed; it only matters again if the sealed configuration is deliberately removed, in which case set a new `SETUP_CLAIM_TOKEN` to start first-run setup over.
