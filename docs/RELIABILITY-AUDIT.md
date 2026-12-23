# Reliability audit: v0.2.1 candidate

Scope: single owner, multiple Obsidian devices and optional OAuth MCP writes.
Baseline: commit `23f70aa`, version 0.2.1. This branch is a candidate, not the
released 0.2.1 package. No live vault, credentials, resource bindings, releases
or deployments were changed during this audit.

## Findings and changes

| Risk | Candidate mitigation | Residual risk |
| --- | --- | --- |
| Missing inventory/path silently trashes a local note | Missing remote paths now retain the local note and show a conflict. User must explicitly restore or confirm deletion locally. | Deletes no longer automatically remove other local copies. A completely empty replacement bucket cannot be distinguished from a new one without external identity. |
| R2 manifest deleted, damaged or pointing at invalid data | Verify manifest digest, fields and live filename uniqueness; fail closed for missing manifest with existing revisions; initialize manifest before writing revisions; verify revision digest and path/head consistency. | Full bucket/account loss still requires an independent backup. Full history is checked during export; normal requests check relevant revisions only. |
| Upload commits but response or checkpoint is lost; user keeps editing | Persist intended content hash and expected revision before sending; reconcile only matching committed content, then upload subsequent edits using new revision. | Depends on Obsidian local storage surviving. No durable cross-device operation ID or server-side acknowledgement journal. |
| Concurrent device and MCP writers | Existing R2 conditional manifest write / expected revision rejects one writer; local conflict retains both copies. | MCP conflict is reported, not queued. Client must reread, merge and explicitly retry. GitHub uses content SHA and has different revision semantics. |
| Interrupted rename | Existing upload-before-delete protection. | Not an atomic rename transaction. Duplicate paths or manual cleanup may be necessary after failure. |
| Cloud delete / overwrite | Existing immutable revision chain and tombstones; verified complete history export and restoration into another R2 store. | History API lists newest ten; restore script is revision-checked for live notes but recreation after deletion uses null expected revision. Do not race restoration with active writers. |
| Embedding outage | Existing source/mirror separation, background retry, lexical fallback. | Search can lag or omit notes; actual Cloudflare quota/load behaviour not tested. |

## Independent backup

The backup CLI exports the exact committed R2 manifest and **every reachable
revision** including tombstones, excluded notes and historical content. It
validates every SHA, path, history link and head, and writes the manifest only
after all revisions. An interrupted export is not a valid backup. It needs
authenticated Wrangler access to the source account and a **new** destination
directory on an encrypted disk outside the repository. Never upload this
directory to a public repository or share it with AI clients.

```sh
npm run backup -- export /private/backup/2026-12-23 <source-bucket> --remote
npm run backup -- verify /private/backup/2026-12-23
npm run backup -- restore-local /private/backup/2026-12-23 /private/restore-drill
```

The restore command validates the complete archive before writing anything,
then creates a new isolated local Miniflare R2 store named `restored-vault`,
publishes the manifest last with conditional creates, and verifies the result.
It never restores remotely. Schedule exports independently of the Worker and
retain multiple encrypted generations outside Cloudflare. This CLI reads one
object at a time through Wrangler, so large histories may take time or consume
R2 requests; it is a correctness-first MVP, not a bulk backup solution. Remote
export requires a real-account operator test and has not been exercised here.

For disaster recovery: pause all devices and MCP writes, verify a backup and
restore into a **new**, empty R2 bucket (operator-controlled migration of the
raw revision objects, then manifest last). Verify all keys and revision
digests, use fresh D1/Vectorize bindings, reindex and verify counts/history,
then reconnect one device at a time. Do not overwrite a live bucket or delete
the old bucket. Remote restore automation and tested cutover remain release
gates. GitHub backend: use an independently stored full repository clone
including history; the R2 CLI does not apply.

## Release gate

Synthetic tests exercise offline reconnection, local edits during a pull,
lost upload responses, simultaneous device/MCP writes, missing inventory,
stale revisions, tombstone recovery and complete backup restoration into an
independent local R2 runtime. Existing OAuth, GitHub and indexing tests
continue to run. AI and Vectorize use fixtures. Actual Obsidian iOS lifecycle,
local-storage persistence, native file APIs, live Cloudflare outages and
provider quotas are not simulated by these tests.

Before sole-copy academic use:

- Run real iPhone/Mac sync and force-close/reopen tests, including offline
  edits and low-storage scenarios, using disposable notes.
- Run a seven-day multi-device and authorised MCP-write soak test.
- Run an independent scheduled encrypted backup and restore drill with
  account-loss assumptions. Measure recovery time and backup lag.
- Add attachment handling or independent PDF/image/Canvas backup; Markdown
  only, 256 KiB per note and 5,000 active notes in this release.
- Confirm research-data permissions, retention and confidentiality before
  sending institutional or sensitive notes to cloud storage or AI providers.
- Keep local vault backups separately from cloud revision histories.

Decision: suitable for a non-critical Markdown pilot with independent backups;
not yet approved as the only copy of academic work. Keep the current MCP
connection read-only until the write-enabled release is explicitly approved
and tested on the actual clients.
