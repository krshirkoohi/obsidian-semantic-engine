# R2 MCP write delivery (experimental)

The existing cloud source is the canonical shared revision store. AI writes commit
to R2 immediately, even with every Obsidian device offline. A persistent delivery
record is published atomically alongside the new head in the same conditional
manifest update. There is no second mutable copy of note text or dependency on an
always-online device. Its current head is the durable delivery queue. Older
operations remain in the ledger and history, but a client need not replay each
intermediate revision to obtain the latest note.

## Operations

With the existing explicit write OAuth grant enabled, R2 MCP exposes
`write_note`, `append_note`, `delete_note`, `restore_revision`,
`list_note_revisions`, `get_note_revision`, and `get_write_status`. Supply a
unique operation ID and reuse exactly the same ID and parameters if the
response is lost. Existing write/delete callers may omit the ID for
compatibility, but cannot safely retry an unknown outcome without first reading
the live revision. Append uses exact text (include any necessary newline) rather
than fuzzy matching.

A stale expected revision rejects the write. A simultaneous manifest commit can
also return 409; inspect the current revision before retrying. Restoration only
uses committed history for the exact path and publishes a fresh revision.
Recovery is bounded to the latest 100 revisions by MCP; the existing backup and
recovery tooling remains available.

## Device receipts

New clients detect the server feature through /api/config, sync using the existing
three-way comparison, checkpoint the baseline, verify local content against the
exact revision and send an authenticated receipt. Receipt failure does not undo
the write; the next sync retries. A device with diverging content records a
conflict and retains its local text and the cloud conflict copy. A receipt is a
point-in-time observation, not proof that an offline device has no later edit.
Old clients still sync but cannot acknowledge tracked operations. A deletion
receipt indicates observed local absence, not that the device previously held
the file.

A status of pending means no observed device receipt; acknowledged means at
least one device applied the revision and no device has an unresolved conflict;
conflict means at least one device reported an unresolved conflict (even if
another device applied it); superseded means the current cloud head changed.
Inspect the device lists in every case. Search indexing is reported separately
from device delivery; vector visibility is eventual. Background scheduled
indexing still covers interrupted refreshes.

The manifest keeps up to 1,000 recent or active operations inline. When that
threshold is reached, the Worker archives older superseded operations to
immutable private R2 objects under `vault/operations/<id>.json` before
committing the updated manifest. Archived operations remain queryable through
`get_write_status`, still honour idempotent retries and reject reused IDs with
different parameters. A defensive cap of 10,000 inline operations remains as a
safety stop. Receipts and archived operation records are private R2 objects;
retain them with the manifest and revision objects in backups. This is a
single-owner system and the shared device token is trusted; receipt IDs are not
independent device authentication. The original GitHub backend retains its
existing revision-checked MCP operations and does not gain R2 delivery tracking.

## Deployment gate

Run the complete integration suite and package the updated plugin. Deploy to a
separate synthetic R2 vault first, test two actual Obsidian clients with one
offline, verify conflicting edits and lost acknowledgement recovery. Preserve
all live resource identifiers/secrets. Update the live Worker and each device
only after the staging tests pass; reconnect AI clients with explicitly granted
write access and refresh their tool list. Never test with real personal notes.
