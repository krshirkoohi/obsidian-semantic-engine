# Verification record

## Current verification approach

Automated tests run the production Worker in Cloudflare's local runtime through Miniflare, with real local D1, KV, R2 and Durable Objects. GitHub, Workers AI and Vectorize use controlled fixtures where noted. Coverage includes OAuth and MCP, delta sync, offline queueing, conflicts, attachment byte equality and metadata-only search, setup sealing (claim code required, single atomic winner), Apple Notes import, binary import rejection, placeholder-secret rejection, update checksum and rollback behaviour, Support Mode privacy, and fresh one-click onboarding with both MirrorCoordinator and VaultCoordinator bound.

Automated tests do not replace physical Mac and iPhone acceptance, a fresh Cloudflare account deploy, or a live usage and billing audit. Record those separately with dates, versions and exact errors.

## Historical version 0.2.1

- Neutral product documentation, configuration defaults, test fixtures and release metadata. Existing storage identifiers, MCP URL, plugin ID and OAuth scopes are unchanged.
- OAuth consent form uses a same-origin referrer policy, a validated callback origin in the content security policy and a browser-bound, one-use consent cookie. Copied passwords with surrounding whitespace are accepted when the stored secret has none.
- The native ChatGPT connection completed OAuth and invoked `sync_status` against the deployed R2 service. This preceding live test used an empty vault after synthetic-note cleanup. No real notes were imported.
- Native Obsidian installation and first sync of the owner’s vault, Claude account testing and public directory publication remain outstanding.

## Version 0.2.0 (23 December 2026)

- 45 passing tests in four files, including three new integration tests with real local R2 bindings and the production Worker.
- Tests cover concurrent first writes, stale edits/deletes, recoverable history and a round trip through two separately authorised MCP clients.
- Type checking, plugin and Worker builds, both GitHub and R2 Wrangler deployment dry runs, and package checksum validation passed.
- AI and Vectorize remain fixtures in these local tests. No cloud resources were deployed, no real accounts connected, and no personal vault data accessed. Native device tests and live semantic retrieval still need verification.

---

## Live acceptance (23 December 2026)

- Deployed a separate Cloudflare R2 vault with the Worker, D1, KV, Vectorize, Workers AI and SQLite Durable Object bindings.
- Unauthenticated device and MCP requests rejected with HTTP 401.
- Synthetic Markdown round trip, live semantic retrieval using a paraphrased query, two independent OAuth clients, cross-client reads and edits, stale revision rejection, reindexing, deletion and restoration passed.
- After cleanup the current vault and search index contained no synthetic active notes, no stale search results and zero index errors. Immutable synthetic revision history remains.
- Native Codex CLI registered the server and completed DCR/PKCE OAuth login in an isolated configuration. No model inference test was run.
- Private ChatGPT plugin package created with OAuth metadata. Native ChatGPT account OAuth and `sync_status` subsequently succeeded; real Claude/Obsidian device tests remain.
- No paid Workers plan upgrade or personal vault access. R2 subscription activation was authorised by the owner. Account billing visibility was unavailable; ongoing usage must stay within included allowances.

## Historical version 0.1.0

Date: 4 October 2026. Target: version 0.1.0.

## Executed automatically

| Check | Result and scope |
|---|---|
| TypeScript | Strict type checking passes. |
| Test suite | 42 automated tests pass across four files. |
| Obsidian build | Browser-targeted CommonJS bundle; only external import is `obsidian`. No Node or Electron runtime dependency. |
| Worker build | esbuild and Wrangler deployment dry run pass with D1, KV, Vectorize, AI and Durable Object bindings. |
| Packaging | Installation ZIP, individual release assets and SHA-256 checksums are produced. Per-deployment portable MCP package generation is tested. |
| Dependencies | npm audit reports zero vulnerabilities after overriding the Obsidian development dependency's Moment version to 2.31.0. |

The tests execute the production Worker in **workerd** through Miniflare. D1, KV and the Durable Object are real local runtime implementations. GitHub and AI/Vectorize are controlled service fixtures. An official MCP SDK client connects through the server's real OAuth flow.

Coverage includes Unicode and Markdown parsing; YAML and unsafe-path rejection; link ambiguity; chunk bounds; first sync and idempotency; empty-device protection; concurrent edits; lost acknowledgements; explicit deletions; delete/edit conflicts; renames with failed uploads; local edits during downloads; offline preservation; authentication boundaries; discovery; OAuth PKCE and code replay; wrong audiences; refresh tokens; read/write scopes; real MCP calls; source citations; lexical fallback; private-repository checks; symlink and truncated-tree rejection; case collisions; bounded indexing; failed-note recovery; serial refreshes; deletion cleanup; origin and size checks; rate limits; plugin packaging and setup input validation.

## Not claimed as completed

- Live deployment to the owner's Cloudflare account, which requires account authentication and resource permissions.
- Live private-repository mutation using the production GitHub token.
- Real Workers AI embedding quality, Vectorize propagation timing and production quotas. Fixture embeddings test the retrieval plumbing, not model quality.
- Native Obsidian installation on macOS, Windows, iOS or Android. Automated tests check the bundle and sync model, not those app hosts.
- Installation into a real ChatGPT account or workspace, including its OAuth callback and mobile support.
- Obsidian Community directory or public ChatGPT plugin-directory approval.

These remaining checks are explicit release-acceptance boundaries. The code must not be described as already deployed or fully verified on physical devices.

## Reproduce

```bash
npm ci
npm run check
npm run deploy -- --dry-run
npm run package
npm audit
```

After account setup, run `npm run smoke -- --write`, connect a real ChatGPT client and perform the two-device checks in `INSTALL.md`. The live smoke command uses a temporary, harmless note and removes it with a revision check.
