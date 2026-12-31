import {
  attachmentMeta,
  attachmentPath,
  digest,
  digestBytes,
  HttpError,
  included,
  includedAttachment,
  MAX_ATTACHMENT_BYTES,
  notePath,
  validateMarkdown,
  type RemoteAttachment,
  type RemoteNote,
} from '../shared';
import type { Env } from './types';

export interface VaultScope {
  tenantId: string;
  vaultId: string;
}

export const DEFAULT_VAULT_SCOPE: VaultScope = { tenantId: 'default', vaultId: 'default' };

const SCOPE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_OP_ID = (id: string) => /^[a-zA-Z0-9_-]{16,100}$/.test(id);
const VALID_SHA = (sha: string) => /^[a-f0-9]{64}$/.test(sha);
const LEGACY_MANIFEST_KEY = 'vault/manifest.json';
const MAX_INDEX_ATTEMPTS = 5;
// SQLite Durable Objects on Workers Free get 100,000 rows written per day and
// cannot start at all once over it; deletes count. Compact in bounded slices.
const MAX_COMPACT_ROWS_PER_RUN = 5_000;
const DAILY_BACKUP_MS = 24 * 60 * 60 * 1000;
const MAX_RETAINED_BACKUPS = 14;
// Snapshot restore verifies R2 objects in pages so a large vault never needs more
// than ~40 R2 subrequests in one invocation (Workers Free allows 50 per request).
// Each page also re-reads the snapshot itself, so 39 + 1 stays under the limit.
export const RESTORE_VERIFY_BATCH = 39;
const RESTORE_MAX_TRANSIENT_RETRIES = 5;

export function validateScope(scope: VaultScope): VaultScope {
  if (!SCOPE_RE.test(scope.tenantId) || !SCOPE_RE.test(scope.vaultId)) {
    throw new HttpError(400, 'Invalid tenant or vault identifier.');
  }
  return { tenantId: scope.tenantId, vaultId: scope.vaultId };
}

export function vaultDoName(scope: VaultScope): string {
  const s = validateScope(scope);
  return `vault:${s.tenantId}:${s.vaultId}`;
}

export function isDefaultScope(scope: VaultScope): boolean {
  return scope.tenantId === 'default' && scope.vaultId === 'default';
}

export function r2Prefix(scope: VaultScope): string {
  const s = validateScope(scope);
  return `tenants/${s.tenantId}/vaults/${s.vaultId}`;
}

export function r2RevisionKey(scope: VaultScope, sha: string): string {
  return `${r2Prefix(scope)}/revisions/${sha}.json`;
}

export function r2AttachmentKey(scope: VaultScope, sha: string): string {
  return `${r2Prefix(scope)}/attachments/${sha}`;
}

export function r2BackupKey(scope: VaultScope, seq: number, timestamp: string): string {
  return `${r2Prefix(scope)}/backups/snapshot-${seq}-${timestamp.replace(/[:.]/g, '-')}.json`;
}

/**
 * Immutable revision object. `old_path` is set only on the first revision written
 * by a rename: it names the path that `previous` belongs to, so history can follow
 * the chain across the rename. Revisions written by earlier versions never carry it; for
 * those the journal/operations rename record is used instead (see historyChain).
 */
type RevisionBlob = { path: string; content: string | null; previous: string | null; at: string; old_path?: string };

type LegacyManifest = {
  commit: string;
  heads: Record<string, { sha: string; size: number; deleted: boolean }>;
  attachments?: Record<string, { sha: string; size: number; mime: string; deleted: boolean; at: string }>;
  operations?: Record<string, { id: string; path: string; sha: string; commit: string; deleted: boolean; fingerprint: string; at: string }>;
};

export type VaultMutationInput = {
  op_id: string;
  kind: 'write' | 'append' | 'delete' | 'restore' | 'rename';
  path: string;
  old_path?: string;
  expected_sha: string | null;
  content?: string;
  revision?: string;
};

export interface JournalEvent {
  seq: number;
  op_id: string;
  kind: string;
  path: string;
  old_path: string | null;
  sha: string;
  prev_sha: string | null;
  size: number;
  mime: string | null;
  deleted: boolean;
  at: string;
}

type HeadRow = {
  path: string;
  path_lower: string;
  kind: string;
  sha: string;
  size: number;
  mime: string | null;
  deleted: number;
  updated_seq: number;
  updated_at: string;
};

type OpRow = {
  op_id: string;
  seq: number;
  path: string;
  old_path: string | null;
  kind: string;
  sha: string;
  deleted: number;
  fingerprint: string;
  at: string;
};

type OutboxRow = {
  seq: number;
  path: string;
  old_path: string | null;
  kind: string;
  sha: string;
  deleted: number;
  attempts: number;
  next_retry_at: number;
  last_error: string | null;
};

interface BackupSnapshotPayload {
  version: 1;
  tenant_id: string;
  vault_id: string;
  head_seq: number;
  min_retained_seq: number;
  exported_at: string;
  heads: HeadRow[];
  operations: OpRow[];
}

interface RestoreJob {
  key: string;
  checksum: string;
  /** Index of the next restore target (see restoreTargets) to verify. */
  next: number;
  total: number;
  status: 'verifying' | 'failed';
  started_at: string;
  updated_at: string;
  transient_failures: number;
  error?: string;
}

interface BackupSnapshotEnvelope {
  checksum: string;
  payload: BackupSnapshotPayload;
}

/**
 * Whether an index outbox row is still the latest change for its paths, given the
 * current heads. `superseded`: a later seq updated the row's path, so the mirror
 * must not apply it. `old_path` is cleared when that path now holds a live note
 * committed after the row (its own row owns it), so the rename's delete is skipped.
 */
export function outboxRowFreshness(
  row: { seq: number; old_path: string | null },
  head: { updated_seq: number } | null,
  oldHead: { updated_seq: number; deleted: number } | null
): { superseded: boolean; old_path: string | null } {
  const superseded = Boolean(head && head.updated_seq > row.seq);
  const oldPathOvertaken = Boolean(row.old_path && oldHead && !oldHead.deleted && oldHead.updated_seq > row.seq);
  return { superseded, old_path: oldPathOvertaken ? null : row.old_path };
}

function parseExcluded(env: Env): string[] {
  return (env.EXCLUDED_PREFIXES || '').split('\n').map(s => s.trim()).filter(Boolean);
}

/**
 * Per-vault SQLite Durable Object holding authoritative heads, ordered change journal,
 * idempotency records, device cursors/receipts, and durable indexing outbox.
 *
 * Durability invariants:
 * 1. R2 revision blobs are immutable (If-None-Match: *) and SHA-256 verified on read.
 * 2. Write-before-publish: R2 blob PUT always completes before the SQLite commit.
 * 3. Deletions record soft tombstones only; immutable R2 revisions are never erased.
 * 4. Every DO instance is pinned to one (tenantId, vaultId) scope.
 */
export class VaultCoordinator {
  private schemaReady = false;
  private excluded: string[];

  constructor(private ctx: DurableObjectState, private env: Env) {
    this.excluded = parseExcluded(env);
  }

  private sql() {
    return this.ctx.storage.sql;
  }

  private ensureSchema() {
    if (this.schemaReady) return;
    const sql = this.sql();
    sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS heads (
        path TEXT PRIMARY KEY,
        path_lower TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        sha TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        mime TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        updated_seq INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS heads_active_lower_idx
        ON heads(kind, path_lower) WHERE deleted = 0;
      CREATE INDEX IF NOT EXISTS heads_active_path_idx
        ON heads(kind, deleted, path);
      CREATE TABLE IF NOT EXISTS journal (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT UNIQUE NOT NULL,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        old_path TEXT,
        sha TEXT NOT NULL,
        prev_sha TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        mime TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS journal_path_seq_idx ON journal(path, seq);
      CREATE TABLE IF NOT EXISTS operations (
        op_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        path TEXT NOT NULL,
        old_path TEXT,
        kind TEXT NOT NULL,
        sha TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        fingerprint TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS receipts (
        op_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        sha TEXT NOT NULL,
        status TEXT NOT NULL,
        at TEXT NOT NULL,
        PRIMARY KEY (op_id, device_id, status)
      );
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        ack_seq INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS index_outbox (
        seq INTEGER PRIMARY KEY,
        path TEXT NOT NULL,
        old_path TEXT,
        kind TEXT NOT NULL,
        sha TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS index_outbox_retry_idx ON index_outbox(next_retry_at, seq);
    `);
    this.migrateSchema();
    this.schemaReady = true;
  }

  /**
   * Versioned, additive schema migrations for existing Durable Object databases.
   * Each step only adds structures (IF NOT EXISTS) and runs once, inside a
   * transaction, so deployed vaults keep every row and a failed step retries.
   */
  private migrateSchema() {
    const sql = this.sql();
    const current = Number(this.getMeta('schema_version') || '1');
    const steps: Array<[number, () => void]> = [
      // v2: keyset paging of the delivery queue by (seq, op_id) instead of OFFSET scans.
      [2, () => sql.exec('CREATE INDEX IF NOT EXISTS operations_seq_idx ON operations(seq, op_id)')],
    ];
    for (const [version, apply] of steps) {
      if (current >= version) continue;
      this.ctx.storage.transactionSync(() => {
        apply();
        this.setMeta('schema_version', String(version));
      });
    }
  }

  private getMeta(key: string): string | null {
    const rows = this.sql().exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray();
    return rows.length ? rows[0].value : null;
  }

  private setMeta(key: string, value: string) {
    this.sql().exec('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', key, value);
  }

  private pinScope(scope: VaultScope): VaultScope {
    const clean = validateScope(scope);
    const serialized = `${clean.tenantId}:${clean.vaultId}`;
    const existing = this.getMeta('scope');
    if (existing && existing !== serialized) {
      throw new HttpError(403, 'Tenant scope mismatch for this vault instance.');
    }
    if (!existing) this.setMeta('scope', serialized);
    if (this.getMeta('min_retained_seq') === null) this.setMeta('min_retained_seq', '0');
    return clean;
  }

  private headSeq(): number {
    const rows = this.sql().exec<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM journal').toArray();
    const maxJournal = rows[0]?.seq ?? 0;
    const metaSeq = Number(this.getMeta('head_seq') || '0');
    return Math.max(maxJournal, metaSeq);
  }

  private allowedNote(path: string): string {
    notePath(path);
    if (!included(path, this.excluded)) throw new HttpError(403, 'This path is excluded from the vault.');
    return path;
  }

  private allowedAttachment(path: string): string {
    attachmentPath(path);
    if (!includedAttachment(path, this.excluded)) throw new HttpError(403, 'This attachment path is excluded from the vault.');
    return path;
  }

  private bucket(): R2Bucket {
    if (!this.env.VAULT_R2) throw new HttpError(503, 'R2 vault is not configured.');
    return this.env.VAULT_R2;
  }

  private async readRevisionBlob(scope: VaultScope, sha: string): Promise<RevisionBlob> {
    if (!VALID_SHA(sha)) throw new HttpError(400, 'Invalid revision.');
    const bucket = this.bucket();
    let obj = await bucket.get(r2RevisionKey(scope, sha));
    if (!obj && isDefaultScope(scope)) {
      obj = await bucket.get(`vault/revisions/${sha}.json`);
    }
    if (!obj) throw new HttpError(503, 'Missing R2 revision. Restore from backup.');
    const value = await obj.json<RevisionBlob>();
    if ((await digest(JSON.stringify(value))) !== sha) {
      throw new HttpError(503, 'R2 revision failed integrity check.');
    }
    return value;
  }

  private async putRevisionBlob(scope: VaultScope, rev: RevisionBlob): Promise<string> {
    const encoded = JSON.stringify(rev);
    const sha = await digest(encoded);
    await this.bucket().put(r2RevisionKey(scope, sha), encoded, {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
    });
    return sha;
  }

  private getHead(path: string, kind: 'note' | 'attachment' = 'note'): HeadRow | null {
    const rows = this.sql()
      .exec<HeadRow>('SELECT * FROM heads WHERE path = ? AND kind = ?', path, kind)
      .toArray();
    return rows.length ? rows[0] : null;
  }

  private getOperation(opId: string): OpRow | null {
    const rows = this.sql().exec<OpRow>('SELECT * FROM operations WHERE op_id = ?', opId).toArray();
    return rows.length ? rows[0] : null;
  }

  /**
   * Index outbox rows are keyed by journal seq (one per change). Before queueing a
   * new change for `paths`, remove what older rows would still do to those paths,
   * dead letters included, while keeping their effect on any other path:
   *  - a row indexing one of `paths` is dropped; if it was a rename whose old_path
   *    is some other path, it becomes a plain index delete of that old_path;
   *  - a rename row whose old_path is one of `paths` keeps indexing its own path
   *    but no longer deletes old_path (the new change now owns that path).
   * Must run inside the caller's transaction.
   */
  private supersedeOutbox(kind: 'note' | 'attachment', paths: string[]) {
    const list = [...new Set(paths)];
    if (!list.length) return;
    const ph = list.map(() => '?').join(',');
    const sql = this.sql();
    sql.exec(
      `DELETE FROM index_outbox WHERE kind = ? AND path IN (${ph}) AND (old_path IS NULL OR old_path IN (${ph}))`,
      kind,
      ...list,
      ...list
    );
    sql.exec(
      `UPDATE index_outbox SET path = old_path, old_path = NULL, deleted = 1, attempts = 0, next_retry_at = 0, last_error = NULL
       WHERE kind = ? AND path IN (${ph}) AND old_path IS NOT NULL`,
      kind,
      ...list
    );
    sql.exec(`UPDATE index_outbox SET old_path = NULL WHERE kind = ? AND old_path IN (${ph})`, kind, ...list);
  }

  /**
   * For a revision written by a rename before revisions recorded `old_path`, find
   * the source path from the journal (indexed by path) or, once the journal has been
   * compacted, from the retained operations table.
   */
  private legacyRenameSource(path: string, sha: string): string | null {
    const fromJournal = this.sql()
      .exec<{ old_path: string | null }>(
        `SELECT old_path FROM journal WHERE path = ? AND sha = ? AND kind = 'rename' AND old_path IS NOT NULL LIMIT 1`,
        path,
        sha
      )
      .toArray()[0]?.old_path;
    if (fromJournal) return fromJournal;
    const fromOps = this.sql()
      .exec<{ old_path: string | null }>(
        `SELECT old_path FROM operations WHERE path = ? AND sha = ? AND kind = 'rename' AND old_path IS NOT NULL LIMIT 1`,
        path,
        sha
      )
      .toArray()[0]?.old_path;
    return fromOps || null;
  }

  /**
   * Walks a note's committed revision chain from its current head, newest first,
   * following it across renames. Every revision must belong to the expected path:
   * the note's own path, or the source path of a rename once the walk passes the
   * rename's first revision. `visit` returns true to stop. Returns the next unvisited
   * revision SHA (null when the chain ended).
   */
  private async historyChain(
    scope: VaultScope,
    path: string,
    max: number,
    visit: (sha: string, rev: RevisionBlob) => boolean
  ): Promise<string | null> {
    const head = this.getHead(path, 'note');
    let sha: string | null = head?.sha ?? null;
    let expected = path;
    // The newer revision just visited, when it carries no old_path (legacy format).
    let legacyNewer: { path: string; sha: string } | null = null;
    for (let count = 0; sha && count < max; count++) {
      const rev = await this.readRevisionBlob(scope, sha);
      if (rev.path !== expected) {
        // Only a recorded rename may change the path; the lookup runs only here, at
        // the step where the path actually changes.
        const source: string | null = legacyNewer ? this.legacyRenameSource(legacyNewer.path, legacyNewer.sha) : null;
        if (source !== rev.path) throw new HttpError(503, 'Invalid history chain.');
        expected = rev.path;
      }
      if (visit(sha, rev)) return null;
      if (typeof rev.old_path === 'string' && rev.old_path) {
        expected = rev.old_path;
        legacyNewer = null;
      } else {
        legacyNewer = { path: rev.path, sha };
      }
      sha = rev.previous;
    }
    return sha;
  }

  /**
   * One-time backward-compatible import from legacy `vault/manifest.json` for default scope.
   * Safe and idempotent; never modifies or deletes legacy R2 objects.
   */
  private async ensureMigrated(scope: VaultScope): Promise<{ migrated: boolean; imported_notes: number; imported_attachments: number }> {
    if (!isDefaultScope(scope)) return { migrated: false, imported_notes: 0, imported_attachments: 0 };
    if (this.getMeta('migrated_from_manifest')) {
      return { migrated: false, imported_notes: 0, imported_attachments: 0 };
    }
    const existingCount = this.sql().exec<{ n: number }>('SELECT COUNT(*) AS n FROM heads').toArray()[0]?.n ?? 0;
    if (existingCount > 0) {
      this.setMeta('migrated_from_manifest', 'skipped_non_empty');
      return { migrated: false, imported_notes: 0, imported_attachments: 0 };
    }
    const legacyObj = await this.bucket().get(LEGACY_MANIFEST_KEY);
    if (!legacyObj) {
      this.setMeta('migrated_from_manifest', 'none');
      return { migrated: false, imported_notes: 0, imported_attachments: 0 };
    }
    const manifest = await legacyObj.json<LegacyManifest>();
    if (!manifest || !VALID_SHA(manifest.commit) || !manifest.heads || typeof manifest.heads !== 'object') {
      throw new HttpError(503, 'Invalid legacy R2 manifest. Restore from backup.');
    }

    const at = new Date().toISOString();
    let importedNotes = 0;
    let importedAttachments = 0;

    this.ctx.storage.transactionSync(() => {
      const sql = this.sql();
      for (const [path, head] of Object.entries(manifest.heads)) {
        const deleted = head.deleted ? 1 : 0;
        const opId = `legacy-migrate-note-${path}`.slice(0, 100);
        sql.exec(
          `INSERT INTO journal(op_id, kind, path, old_path, sha, prev_sha, size, mime, deleted, at)
           VALUES (?, ?, ?, NULL, ?, NULL, ?, NULL, ?, ?)`,
          `${opId}-${head.sha.slice(0, 12)}`,
          deleted ? 'delete' : 'create',
          path,
          head.sha,
          head.size || 0,
          deleted,
          at
        );
        const seq = sql.exec<{ seq: number }>('SELECT last_insert_rowid() AS seq').toArray()[0].seq;
        sql.exec(
          `INSERT OR REPLACE INTO heads(path, path_lower, kind, sha, size, mime, deleted, updated_seq, updated_at)
           VALUES (?, ?, 'note', ?, ?, NULL, ?, ?, ?)`,
          path,
          path.toLowerCase(),
          head.sha,
          head.size || 0,
          deleted,
          seq,
          at
        );
        importedNotes++;
      }

      for (const [path, att] of Object.entries(manifest.attachments || {})) {
        const deleted = att.deleted ? 1 : 0;
        sql.exec(
          `INSERT INTO journal(op_id, kind, path, old_path, sha, prev_sha, size, mime, deleted, at)
           VALUES (?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?)`,
          `legacy-migrate-att-${att.sha.slice(0, 16)}-${importedAttachments}`,
          deleted ? 'attachment_delete' : 'attachment_put',
          path,
          att.sha,
          att.size || 0,
          att.mime || null,
          deleted,
          att.at || at
        );
        const seq = sql.exec<{ seq: number }>('SELECT last_insert_rowid() AS seq').toArray()[0].seq;
        sql.exec(
          `INSERT OR REPLACE INTO heads(path, path_lower, kind, sha, size, mime, deleted, updated_seq, updated_at)
           VALUES (?, ?, 'attachment', ?, ?, ?, ?, ?, ?)`,
          path,
          path.toLowerCase(),
          att.sha,
          att.size || 0,
          att.mime || null,
          deleted,
          seq,
          att.at || at
        );
        importedAttachments++;
      }

      for (const op of Object.values(manifest.operations || {})) {
        const head = this.getHead(op.path, 'note');
        sql.exec(
          `INSERT OR IGNORE INTO operations(op_id, seq, path, old_path, kind, sha, deleted, fingerprint, at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
          op.id,
          head?.updated_seq ?? 0,
          op.path,
          op.deleted ? 'delete' : 'write',
          op.sha,
          op.deleted ? 1 : 0,
          op.fingerprint,
          op.at
        );
      }

      this.setMeta('head_seq', String(this.headSeq()));
      this.setMeta('migrated_from_manifest', manifest.commit);
    });

    return { migrated: true, imported_notes: importedNotes, imported_attachments: importedAttachments };
  }

  private async mutate(scope: VaultScope, input: VaultMutationInput) {
    this.allowedNote(input.path);
    if (input.kind === 'rename') {
      if (!input.old_path) throw new HttpError(400, 'Rename requires old_path.');
      this.allowedNote(input.old_path);
      if (input.old_path === input.path) throw new HttpError(400, 'Rename source and destination must differ.');
    }
    if (!VALID_OP_ID(input.op_id)) {
      throw new HttpError(400, 'Use a unique operation ID of 16-100 letters, digits, underscores or hyphens.');
    }
    if (input.expected_sha !== null && !VALID_SHA(input.expected_sha)) {
      throw new HttpError(400, 'A valid expected revision is required.');
    }

    const fingerprint = await digest(
      JSON.stringify([input.kind, input.path, input.old_path ?? null, input.expected_sha, input.content ?? null, input.revision ?? null])
    );

    const existingOp = this.getOperation(input.op_id);
    if (existingOp) {
      if (existingOp.fingerprint !== fingerprint) {
        throw new HttpError(409, 'Operation ID was already used for different parameters.');
      }
      return {
        operation_id: existingOp.op_id,
        seq: existingOp.seq,
        path: existingOp.path,
        old_path: existingOp.old_path,
        sha: existingOp.sha,
        deleted: existingOp.deleted === 1,
        cloud_committed: true,
        delivery: 'pending' as const,
        replayed: true,
      };
    }

    // Pre-validate and resolve content before Phase 1 R2 write.
    const at = new Date().toISOString();
    let content: string | null = null;
    let prevSha: string | null = null;
    let renameSourceHead: HeadRow | null = null;

    if (input.kind === 'write') {
      content = input.content ?? '';
      validateMarkdown(content);
      const cur = this.getHead(input.path, 'note');
      const liveSha = cur && !cur.deleted ? cur.sha : null;
      if (liveSha !== input.expected_sha) {
        throw new HttpError(409, 'The note changed on another device. Read the latest revision with get_note before editing.');
      }
      prevSha = cur?.sha ?? null;
    } else if (input.kind === 'append') {
      const cur = this.getHead(input.path, 'note');
      if (!cur || cur.deleted) throw new HttpError(404, 'Note not found.');
      if (cur.sha !== input.expected_sha) {
        throw new HttpError(409, 'The note changed on another device or in an earlier step. Read the latest revision with get_note before appending with a fresh operation_id.');
      }
      const prevRev = await this.readRevisionBlob(scope, cur.sha);
      if (prevRev.content === null) throw new HttpError(404, 'Note was deleted.');
      content = prevRev.content + (input.content ?? '');
      validateMarkdown(content);
      prevSha = cur.sha;
    } else if (input.kind === 'delete') {
      if (input.expected_sha === null) throw new HttpError(400, 'Deletion requires the current expected_sha.');
      const cur = this.getHead(input.path, 'note');
      if (!cur || cur.deleted || cur.sha !== input.expected_sha) {
        throw new HttpError(409, 'The note changed on another device. Read the latest revision with get_note before deleting.');
      }
      content = null;
      prevSha = cur.sha;
    } else if (input.kind === 'restore') {
      if (!input.revision || !VALID_SHA(input.revision)) throw new HttpError(400, 'A valid target revision SHA is required.');
      const cur = this.getHead(input.path, 'note');
      const liveSha = cur && !cur.deleted ? cur.sha : null;
      if (liveSha !== input.expected_sha) {
        throw new HttpError(409, 'The note changed on another device. Read the latest revision with get_note before restoring.');
      }
      let restoredContent: string | null = null;
      await this.historyChain(scope, input.path, 100, (sha, rev) => {
        if (sha === input.revision && rev.content !== null) {
          restoredContent = rev.content;
          return true;
        }
        return false;
      });
      if (restoredContent === null) {
        throw new HttpError(404, 'Revision is not among the 100 most recent committed, recoverable versions of this note.');
      }
      validateMarkdown(restoredContent as string);
      content = restoredContent as string;
      prevSha = cur?.sha ?? null;
    } else if (input.kind === 'rename') {
      if (input.expected_sha === null) throw new HttpError(400, 'Rename requires the current expected_sha of old_path.');
      renameSourceHead = this.getHead(input.old_path!, 'note');
      if (!renameSourceHead || renameSourceHead.deleted || renameSourceHead.sha !== input.expected_sha) {
        throw new HttpError(409, 'The source note changed on another device. Refresh before renaming.');
      }
      const prevRev = await this.readRevisionBlob(scope, renameSourceHead.sha);
      if (prevRev.content === null) throw new HttpError(404, 'Source note was deleted.');
      content = input.content !== undefined ? input.content : prevRev.content;
      validateMarkdown(content);
      prevSha = renameSourceHead.sha;
    }

    // Phase 1: Write immutable R2 revision object(s) BEFORE mutating DO SQLite.
    const newRev: RevisionBlob = input.kind === 'rename'
      ? { path: input.path, content, previous: prevSha, at, old_path: input.old_path! }
      : { path: input.path, content, previous: prevSha, at };
    const newSha = await this.putRevisionBlob(scope, newRev);
    let oldTombstoneSha: string | null = null;
    if (input.kind === 'rename' && renameSourceHead) {
      const tombRev: RevisionBlob = { path: input.old_path!, content: null, previous: renameSourceHead.sha, at };
      oldTombstoneSha = await this.putRevisionBlob(scope, tombRev);
    }

    const size = content === null ? 0 : new TextEncoder().encode(content).length;
    const deletedFlag = content === null ? 1 : 0;

    // Phase 2: Atomic SQLite transaction in DO (re-validating expected_sha and collisions).
    const committed = this.ctx.storage.transactionSync(() => {
      const sql = this.sql();
      const raceOp = this.getOperation(input.op_id);
      if (raceOp) {
        if (raceOp.fingerprint !== fingerprint) {
          throw new HttpError(409, 'Operation ID was already used for different parameters.');
        }
        return {
          operation_id: raceOp.op_id,
          seq: raceOp.seq,
          path: raceOp.path,
          old_path: raceOp.old_path,
          sha: raceOp.sha,
          deleted: raceOp.deleted === 1,
          cloud_committed: true,
          delivery: 'pending' as const,
          replayed: true,
        };
      }

      if (input.kind === 'rename') {
        const src = this.getHead(input.old_path!, 'note');
        if (!src || src.deleted || src.sha !== input.expected_sha) {
          throw new HttpError(409, 'The source note changed on another device. Refresh before renaming.');
        }
        const dst = this.getHead(input.path, 'note');
        if (dst && !dst.deleted) {
          throw new HttpError(409, 'A note already exists at the destination path.');
        }
        // Check case-insensitive collision excluding old_path (allows case-only rename alpha.md -> Alpha.md).
        const collision = sql
          .exec<{ path: string }>(
            `SELECT path FROM heads WHERE kind = 'note' AND deleted = 0 AND path_lower = ? AND path != ?`,
            input.path.toLowerCase(),
            input.old_path!
          )
          .toArray();
        if (collision.length) {
          throw new HttpError(409, 'A note with this filename already exists (ignoring case).');
        }
      } else {
        const cur = this.getHead(input.path, 'note');
        const liveSha = cur && !cur.deleted ? cur.sha : null;
        if (liveSha !== input.expected_sha) {
          throw new HttpError(409, 'The note changed on another device. Read the latest revision with get_note before editing.');
        }
        if (deletedFlag === 0) {
          const collision = sql
            .exec<{ path: string }>(
              `SELECT path FROM heads WHERE kind = 'note' AND deleted = 0 AND path_lower = ? AND path != ?`,
              input.path.toLowerCase(),
              input.path
            )
            .toArray();
          if (collision.length) {
            throw new HttpError(409, 'A note with this filename already exists (ignoring case).');
          }
        }
      }

      const journalKind = input.kind === 'write' ? (input.expected_sha === null ? 'create' : 'edit') : input.kind;
      sql.exec(
        `INSERT INTO journal(op_id, kind, path, old_path, sha, prev_sha, size, mime, deleted, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        input.op_id,
        journalKind,
        input.path,
        input.old_path ?? null,
        newSha,
        prevSha,
        size,
        deletedFlag,
        at
      );
      const seq = sql.exec<{ seq: number }>('SELECT last_insert_rowid() AS seq').toArray()[0].seq;

      // The new row is authoritative for path (and old_path): drop or narrow every
      // older queued row for them, dead letters included, so retrying an older
      // change can never re-index stale text or revive a deleted note.
      this.supersedeOutbox('note', input.old_path ? [input.path, input.old_path] : [input.path]);

      if (input.kind === 'rename') {
        // Tombstone old_path first so case-only rename satisfies the unique index on active path_lower.
        sql.exec(
          `INSERT OR REPLACE INTO heads(path, path_lower, kind, sha, size, mime, deleted, updated_seq, updated_at)
           VALUES (?, ?, 'note', ?, 0, NULL, 1, ?, ?)`,
          input.old_path!,
          input.old_path!.toLowerCase(),
          oldTombstoneSha!,
          seq,
          at
        );
        sql.exec(
          `INSERT OR REPLACE INTO heads(path, path_lower, kind, sha, size, mime, deleted, updated_seq, updated_at)
           VALUES (?, ?, 'note', ?, ?, NULL, 0, ?, ?)`,
          input.path,
          input.path.toLowerCase(),
          newSha,
          size,
          seq,
          at
        );
        sql.exec(
          `INSERT OR REPLACE INTO index_outbox(seq, path, old_path, kind, sha, deleted, attempts, next_retry_at, last_error)
           VALUES (?, ?, ?, 'note', ?, 0, 0, 0, NULL)`,
          seq,
          input.path,
          input.old_path!,
          newSha
        );
      } else {
        sql.exec(
          `INSERT OR REPLACE INTO heads(path, path_lower, kind, sha, size, mime, deleted, updated_seq, updated_at)
           VALUES (?, ?, 'note', ?, ?, NULL, ?, ?, ?)`,
          input.path,
          input.path.toLowerCase(),
          newSha,
          size,
          deletedFlag,
          seq,
          at
        );
        sql.exec(
          `INSERT OR REPLACE INTO index_outbox(seq, path, kind, sha, deleted, attempts, next_retry_at, last_error)
           VALUES (?, ?, 'note', ?, ?, 0, 0, NULL)`,
          seq,
          input.path,
          newSha,
          deletedFlag
        );
      }

      sql.exec(
        `INSERT INTO operations(op_id, seq, path, old_path, kind, sha, deleted, fingerprint, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.op_id,
        seq,
        input.path,
        input.old_path ?? null,
        journalKind,
        newSha,
        deletedFlag,
        fingerprint,
        at
      );

      this.setMeta('head_seq', String(seq));
      return {
        operation_id: input.op_id,
        seq,
        path: input.path,
        old_path: input.old_path ?? null,
        sha: newSha,
        deleted: deletedFlag === 1,
        cloud_committed: true,
        delivery: 'pending' as const,
      };
    });

    return committed;
  }

  private async readNote(scope: VaultScope, path: string) {
    this.allowedNote(path);
    const head = this.getHead(path, 'note');
    if (!head || head.deleted) throw new HttpError(404, 'Note not found.');
    const rev = await this.readRevisionBlob(scope, head.sha);
    if (rev.content === null) throw new HttpError(404, 'Note was deleted.');
    validateMarkdown(rev.content);
    return { path, sha: head.sha, content: rev.content, seq: head.updated_seq, commit: String(this.headSeq()) };
  }

  /**
   * Marks outbox items a newer change has already overtaken, so the mirror never
   * applies an older revision over a newer one (for example a retried old edit
   * after a delete). An item is `superseded` when the head for its path was
   * updated by a later seq; the newer change has its own row (or was already
   * indexed). A rename's old_path delete is dropped when that path holds a live
   * note committed later, so it cannot erase the re-created note's index.
   */
  private annotateOutbox(rows: OutboxRow[]) {
    return rows.map(row => {
      const head = this.getHead(row.path, row.kind === 'attachment' ? 'attachment' : 'note');
      const oldHead = row.old_path ? this.getHead(row.old_path, 'note') : null;
      return { ...row, ...outboxRowFreshness(row, head, oldHead) };
    });
  }

  private listNotes() {
    const rows = this.sql()
      .exec<HeadRow>(`SELECT * FROM heads WHERE kind = 'note' AND deleted = 0 ORDER BY path ASC`)
      .toArray();
    const notes: RemoteNote[] = rows
      .filter(r => included(r.path, this.excluded))
      .map(r => ({ path: r.path, sha: r.sha, size: r.size }));
    return { commit: String(this.headSeq()), notes };
  }

  private async history(scope: VaultScope, path: string, limit = 20) {
    this.allowedNote(path);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit || 20)));
    const versions: { sha: string; at: string; deleted: boolean; content: string | null; path: string }[] = [];
    const next = await this.historyChain(scope, path, safeLimit, (sha, rev) => {
      // `path` is where this revision lived: it differs from the requested path for
      // revisions from before a rename.
      versions.push({ sha, at: rev.at, deleted: rev.content === null, content: rev.content, path: rev.path });
      return false;
    });
    return { path, versions, truncated: next !== null };
  }

  private async readRevision(scope: VaultScope, path: string, targetSha: string) {
    this.allowedNote(path);
    if (!VALID_SHA(targetSha)) throw new HttpError(400, 'Invalid revision.');
    let found: { path: string; sha: string; at: string; deleted: boolean; content: string | null; revision_path: string } | null = null;
    await this.historyChain(scope, path, 100, (sha, rev) => {
      if (sha !== targetSha) return false;
      if (rev.content !== null) validateMarkdown(rev.content);
      found = { path, sha, at: rev.at, deleted: rev.content === null, content: rev.content, revision_path: rev.path };
      return true;
    });
    if (!found) throw new HttpError(404, 'Revision is not among the 100 most recent committed versions of this note.');
    return found;
  }

  private deliveryQueue(offset = 0, limit = 50, after?: { seq: number; id: string }) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    if (after) {
      // Keyset paging from the device's last-receipt mark: reads only rows after it
      // through operations_seq_idx instead of re-scanning the queue with OFFSET.
      const afterSeq = Math.max(0, Math.floor(after.seq || 0));
      const afterId = String(after.id || '');
      const rows = this.sql()
        .exec<{ op_id: string; seq: number; path: string; sha: string; deleted: number }>(
          `SELECT o.op_id, o.seq, o.path, o.sha, o.deleted
           FROM operations o
           JOIN heads h ON h.path = o.path AND h.kind = 'note' AND h.sha = o.sha
           WHERE o.seq >= ? AND (o.seq > ? OR o.op_id > ?)
           ORDER BY o.seq ASC, o.op_id ASC
           LIMIT ?`,
          afterSeq,
          afterSeq,
          afterId,
          safeLimit + 1
        )
        .toArray();
      const hasMore = rows.length > safeLimit;
      const raw = rows.slice(0, safeLimit);
      const last = raw[raw.length - 1];
      return {
        deliveries: raw.filter(r => included(r.path, this.excluded)).map(r => ({ id: r.op_id, seq: r.seq, path: r.path, sha: r.sha, deleted: r.deleted === 1 })),
        next_offset: null,
        next_after_seq: last ? last.seq : afterSeq,
        next_after_id: last ? last.op_id : afterId,
        has_more: hasMore,
      };
    }
    const safeOffset = Math.max(0, Math.floor(offset || 0));
    const rows = this.sql()
      .exec<{ op_id: string; seq: number; path: string; sha: string; deleted: number }>(
        `SELECT o.op_id, o.seq, o.path, o.sha, o.deleted
         FROM operations o
         JOIN heads h ON h.path = o.path AND h.kind = 'note' AND h.sha = o.sha
         ORDER BY o.seq ASC, o.op_id ASC
         LIMIT ? OFFSET ?`,
        safeLimit + 1,
        safeOffset
      )
      .toArray();
    const hasMore = rows.length > safeLimit;
    const page = rows.slice(0, safeLimit).filter(r => included(r.path, this.excluded));
    return {
      deliveries: page.map(r => ({ id: r.op_id, path: r.path, sha: r.sha, deleted: r.deleted === 1 })),
      next_offset: hasMore ? safeOffset + safeLimit : null,
    };
  }

  /**
   * Receipts only matter while their operation is still the current head revision.
   * Remove receipts for superseded or vanished operations in bounded passes.
   */
  private pruneReceipts(limit = 5000) {
    const sql = this.sql();
    const before = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM receipts').toArray()[0]?.n ?? 0;
    if (!before) return 0;
    sql.exec(
      `DELETE FROM receipts WHERE rowid IN (
         SELECT r.rowid FROM receipts r
         LEFT JOIN operations o ON o.op_id = r.op_id
         LEFT JOIN heads h ON h.path = o.path AND h.kind = 'note' AND h.sha = o.sha
         WHERE h.path IS NULL
         LIMIT ?
       )`,
      Math.max(1, Math.floor(limit))
    );
    const after = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM receipts').toArray()[0]?.n ?? 0;
    return before - after;
  }

  private updateCursor(deviceId: string, ackSeq: number) {
    if (!VALID_OP_ID(deviceId)) throw new HttpError(400, 'Invalid device ID.');
    if (!Number.isInteger(ackSeq) || ackSeq < 0) throw new HttpError(400, 'Invalid cursor value.');
    const at = new Date().toISOString();
    this.sql().exec(
      `INSERT INTO devices(device_id, ack_seq, last_seen_at) VALUES (?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET ack_seq = MAX(ack_seq, excluded.ack_seq), last_seen_at = excluded.last_seen_at`,
      deviceId,
      ackSeq,
      at
    );
    return { device_id: deviceId, ack_seq: ackSeq, head_seq: this.headSeq() };
  }

  private async pushBatch(scope: VaultScope, ops: VaultMutationInput[]) {
    // Cap at 20 ops per request so worst-case rename batches (2 R2 PUTs each)
    // stay safely under Cloudflare Workers Free Tier's 50-subrequest limit.
    if (!Array.isArray(ops) || ops.length === 0 || ops.length > 20) {
      throw new HttpError(400, 'Push batch must contain between 1 and 20 operations.');
    }
    const results: Array<{
      op_id: string;
      ok: boolean;
      status: number;
      seq?: number;
      path?: string;
      old_path?: string | null;
      sha?: string;
      deleted?: boolean;
      replayed?: boolean;
      error?: string;
    }> = [];
    for (const op of ops) {
      try {
        const res = await this.mutate(scope, op);
        results.push({
          op_id: op.op_id,
          ok: true,
          status: 200,
          seq: res.seq,
          path: res.path,
          old_path: res.old_path,
          sha: res.sha,
          deleted: res.deleted,
          replayed: 'replayed' in res ? Boolean(res.replayed) : false,
        });
      } catch (e) {
        results.push({
          op_id: op?.op_id || '',
          ok: false,
          status: e instanceof HttpError ? e.status : 500,
          error: e instanceof HttpError ? e.message : 'Operation failed.',
        });
      }
    }
    return { head_seq: this.headSeq(), results };
  }

  private listAttachments(): { commit: string; attachments: RemoteAttachment[]; total_bytes: number } {
    const rows = this.sql()
      .exec<HeadRow>(`SELECT * FROM heads WHERE kind = 'attachment' AND deleted = 0 ORDER BY path ASC`)
      .toArray();
    const attachments: RemoteAttachment[] = [];
    let total_bytes = 0;
    for (const r of rows) {
      if (!includedAttachment(r.path, this.excluded)) continue;
      const meta = attachmentMeta(r.path);
      if (!meta) continue;
      attachments.push({ path: r.path, sha: r.sha, size: r.size, type: meta.type, mime: r.mime || meta.mime });
      total_bytes += r.size;
    }
    return { commit: String(this.headSeq()), attachments, total_bytes };
  }

  private async readAttachment(scope: VaultScope, path: string) {
    this.allowedAttachment(path);
    const head = this.getHead(path, 'attachment');
    if (!head || head.deleted) throw new HttpError(404, 'Attachment not found.');
    const bucket = this.bucket();
    let obj = await bucket.get(r2AttachmentKey(scope, head.sha));
    if (!obj && isDefaultScope(scope)) obj = await bucket.get(`vault/attachments/${head.sha}`);
    if (!obj) throw new HttpError(503, 'Missing R2 attachment blob. Restore from backup.');
    const bytes = await obj.arrayBuffer();
    if ((await digestBytes(bytes)) !== head.sha) throw new HttpError(503, 'R2 attachment failed integrity check.');
    return { path, sha: head.sha, size: bytes.byteLength, mime: head.mime || 'application/octet-stream', bytes };
  }

  private removeAttachment(opId: string, path: string, expectedSha: string) {
    this.allowedAttachment(path);
    if (!VALID_OP_ID(opId)) throw new HttpError(400, 'Invalid operation ID.');
    if (!VALID_SHA(expectedSha)) throw new HttpError(400, 'A valid expected attachment revision is required.');
    const at = new Date().toISOString();
    const seq = this.ctx.storage.transactionSync(() => {
      const sql = this.sql();
      const head = this.getHead(path, 'attachment');
      if (!head || head.deleted || head.sha !== expectedSha) {
        throw new HttpError(409, 'The attachment changed on another device. Refresh before deleting.');
      }
      sql.exec(
        `INSERT INTO journal(op_id, kind, path, old_path, sha, prev_sha, size, mime, deleted, at)
         VALUES (?, 'attachment_delete', ?, NULL, ?, ?, 0, ?, 1, ?)`,
        opId,
        path,
        head.sha,
        head.sha,
        head.mime,
        at
      );
      const nextSeq = sql.exec<{ seq: number }>('SELECT last_insert_rowid() AS seq').toArray()[0].seq;
      sql.exec(
        `INSERT OR REPLACE INTO heads(path, path_lower, kind, sha, size, mime, deleted, updated_seq, updated_at)
         VALUES (?, ?, 'attachment', ?, 0, ?, 1, ?, ?)`,
        path,
        path.toLowerCase(),
        head.sha,
        head.mime,
        nextSeq,
        at
      );
      this.supersedeOutbox('attachment', [path]);
      sql.exec(
        `INSERT OR REPLACE INTO index_outbox(seq, path, kind, sha, deleted, attempts, next_retry_at, last_error)
         VALUES (?, ?, 'attachment', ?, 1, 0, 0, NULL)`,
        nextSeq,
        path,
        head.sha
      );
      this.setMeta('head_seq', String(nextSeq));
      return nextSeq;
    });
    return { path, deleted: true as const, seq, commit: String(seq) };
  }

  private delta(cursor: number, limit = 200) {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit || 200)));
    const minRetained = Number(this.getMeta('min_retained_seq') || '0');
    const headSeq = this.headSeq();
    if (cursor < minRetained) {
      return {
        expired: true as const,
        code: 'cursor_expired',
        min_cursor: minRetained,
        head_seq: headSeq,
      };
    }
    const rows = this.sql()
      .exec<{
        seq: number;
        op_id: string;
        kind: string;
        path: string;
        old_path: string | null;
        sha: string;
        prev_sha: string | null;
        size: number;
        mime: string | null;
        deleted: number;
        at: string;
      }>('SELECT * FROM journal WHERE seq > ? ORDER BY seq ASC LIMIT ?', cursor, safeLimit + 1)
      .toArray();
    const hasMore = rows.length > safeLimit;
    const page = rows.slice(0, safeLimit).filter(r => included(r.path, this.excluded) || includedAttachment(r.path, this.excluded));
    const lastSeq = rows.length ? rows[Math.min(rows.length, safeLimit) - 1].seq : cursor;
    const events: JournalEvent[] = page.map(r => ({
      seq: r.seq,
      op_id: r.op_id,
      kind: r.kind,
      path: r.path,
      old_path: r.old_path,
      sha: r.sha,
      prev_sha: r.prev_sha,
      size: r.size,
      mime: r.mime,
      deleted: r.deleted === 1,
      at: r.at,
    }));
    return {
      expired: false as const,
      events,
      next_cursor: lastSeq,
      has_more: hasMore,
      head_seq: headSeq,
    };
  }

  private snapshotPage(afterPath = '', limit = 500, requestedSeq?: number) {
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit || 500)));
    const snapshotSeq = requestedSeq !== undefined && requestedSeq >= 0 ? requestedSeq : this.headSeq();
    const rows = this.sql()
      .exec<HeadRow>(
        `SELECT * FROM heads WHERE kind = 'note' AND deleted = 0 AND path > ? ORDER BY path ASC LIMIT ?`,
        afterPath,
        safeLimit + 1
      )
      .toArray();
    const hasMore = rows.length > safeLimit;
    const page = rows.slice(0, safeLimit).filter(r => included(r.path, this.excluded));
    const notes: RemoteNote[] = page.map(r => ({ path: r.path, sha: r.sha, size: r.size }));
    const nextAfter = hasMore ? rows[safeLimit - 1].path : null;
    return { snapshot_seq: snapshotSeq, notes, next_after: nextAfter, has_more: hasMore };
  }

  private compactJournal(retainDays = 30, retainEvents = 50000, nowMs = Date.now()) {
    const headSeq = this.headSeq();
    const cutoffIso = new Date(nowMs - retainDays * 86400 * 1000).toISOString();
    const keepFromSeq = Math.max(0, headSeq - retainEvents);

    // Never compact above the oldest recently-active device cursor unless past the retention window.
    const activeDevices = this.sql()
      .exec<{ ack_seq: number }>('SELECT ack_seq FROM devices WHERE last_seen_at >= ?', cutoffIso)
      .toArray();
    const minActiveDeviceSeq = activeDevices.length
      ? Math.min(...activeDevices.map(d => d.ack_seq))
      : keepFromSeq;

    const maxCompactSeq = Math.min(keepFromSeq, minActiveDeviceSeq);
    if (maxCompactSeq <= 0) return { compacted: 0, min_retained_seq: Number(this.getMeta('min_retained_seq') || '0') };

    return this.ctx.storage.transactionSync(() => {
      const sql = this.sql();
      const victims = sql
        .exec<{ max_seq: number | null; count: number }>(
          'SELECT MAX(seq) AS max_seq, COUNT(*) AS count FROM (SELECT seq FROM journal WHERE seq <= ? AND at < ? ORDER BY seq ASC LIMIT ?)',
          maxCompactSeq,
          cutoffIso,
          MAX_COMPACT_ROWS_PER_RUN
        )
        .toArray()[0];
      if (!victims || !victims.count || !victims.max_seq) {
        return { compacted: 0, min_retained_seq: Number(this.getMeta('min_retained_seq') || '0') };
      }
      sql.exec('DELETE FROM journal WHERE seq <= ?', victims.max_seq);
      sql.exec('DELETE FROM receipts WHERE op_id IN (SELECT op_id FROM operations WHERE seq <= ? AND at < ?)', victims.max_seq, cutoffIso);
      const prunedOps = sql
        .exec<{ count: number }>('SELECT COUNT(*) AS count FROM operations WHERE seq <= ? AND at < ?', victims.max_seq, cutoffIso)
        .toArray()[0]?.count ?? 0;
      sql.exec('DELETE FROM operations WHERE seq <= ? AND at < ?', victims.max_seq, cutoffIso);
      const prevMin = Number(this.getMeta('min_retained_seq') || '0');
      const nextMin = Math.max(prevMin, victims.max_seq);
      this.setMeta('min_retained_seq', String(nextMin));
      return { compacted: victims.count, pruned_operations: prunedOps, min_retained_seq: nextMin };
    });
  }

  private acknowledgeReceipt(opId: string, deviceId: string, sha: string, status: 'applied' | 'conflict', ackSeq?: number) {
    if (!VALID_OP_ID(opId) || !VALID_OP_ID(deviceId) || !VALID_SHA(sha)) {
      throw new HttpError(400, 'Invalid delivery receipt.');
    }
    const op = this.getOperation(opId);
    if (!op) throw new HttpError(404, 'Operation not found.');
    this.allowedNote(op.path);
    if (op.sha !== sha) throw new HttpError(409, 'Receipt revision does not match the operation.');
    const at = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      const sql = this.sql();
      sql.exec(
        `INSERT OR IGNORE INTO receipts(op_id, device_id, sha, status, at) VALUES (?, ?, ?, ?, ?)`,
        opId,
        deviceId,
        sha,
        status,
        at
      );
      if (ackSeq !== undefined && ackSeq >= 0) {
        sql.exec(
          `INSERT INTO devices(device_id, ack_seq, last_seen_at) VALUES (?, ?, ?)
           ON CONFLICT(device_id) DO UPDATE SET ack_seq = MAX(ack_seq, excluded.ack_seq), last_seen_at = excluded.last_seen_at`,
          deviceId,
          ackSeq,
          at
        );
      }
    });
    return { acknowledged: true };
  }

  private operationStatus(opId: string) {
    if (!VALID_OP_ID(opId)) throw new HttpError(400, 'Invalid operation ID.');
    const op = this.getOperation(opId);
    if (!op) throw new HttpError(404, 'Operation not found.');
    this.allowedNote(op.path);
    const head = this.getHead(op.path, 'note');
    const current = head?.sha === op.sha;
    const rows = this.sql()
      .exec<{ device_id: string; status: string }>('SELECT device_id, status FROM receipts WHERE op_id = ?', opId)
      .toArray();
    const applied = new Set<string>();
    const conflicts = new Set<string>();
    for (const r of rows) {
      if (r.status === 'applied') applied.add(r.device_id);
      if (r.status === 'conflict') conflicts.add(r.device_id);
    }
    const conflictDevices = [...conflicts].filter(d => !applied.has(d));
    // Delta-sync devices do not post per-operation receipts: a device cursor at or
    // past this operation's seq proves the device pulled it.
    const cursorDevices = this.sql()
      .exec<{ device_id: string }>('SELECT device_id FROM devices WHERE ack_seq >= ?', op.seq)
      .toArray()
      .map(d => d.device_id)
      .filter(d => !applied.has(d) && !conflicts.has(d));
    for (const d of cursorDevices) applied.add(d);
    return {
      id: op.op_id,
      seq: op.seq,
      path: op.path,
      sha: op.sha,
      deleted: op.deleted === 1,
      at: op.at,
      cloud_committed: true,
      current,
      delivery: !current ? 'superseded' : conflictDevices.length ? 'conflict' : applied.size ? 'acknowledged' : 'pending',
      applied_devices: [...applied],
      cursor_devices: cursorDevices,
      conflict_devices: conflictDevices,
    };
  }

  private async exportSnapshotToR2(scope: VaultScope) {
    const exportedAt = new Date().toISOString();
    const headSeq = this.headSeq();
    const minRetained = Number(this.getMeta('min_retained_seq') || '0');
    const heads = this.sql().exec<HeadRow>('SELECT * FROM heads ORDER BY kind ASC, path ASC').toArray();
    const operations = this.sql().exec<OpRow>('SELECT * FROM operations ORDER BY seq ASC').toArray();
    const payload: BackupSnapshotPayload = {
      version: 1,
      tenant_id: scope.tenantId,
      vault_id: scope.vaultId,
      head_seq: headSeq,
      min_retained_seq: minRetained,
      exported_at: exportedAt,
      heads,
      operations,
    };
    const checksum = await digest(JSON.stringify(payload));
    const envelope: BackupSnapshotEnvelope = { checksum, payload };
    const key = r2BackupKey(scope, headSeq, exportedAt);
    await this.bucket().put(key, JSON.stringify(envelope), {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
    });
    return { key, checksum, head_seq: headSeq, heads_count: heads.length, operations_count: operations.length };
  }

  private async loadBackupSnapshot(scope: VaultScope, key: string): Promise<BackupSnapshotEnvelope> {
    const expectedPrefix = `${r2Prefix(scope)}/backups/`;
    if (typeof key !== 'string' || !key.startsWith(expectedPrefix)) {
      throw new HttpError(403, 'Snapshot key does not belong to this tenant/vault.');
    }
    const obj = await this.bucket().get(key);
    if (!obj) throw new HttpError(404, 'Backup snapshot not found in R2.');
    const envelope = await obj.json<BackupSnapshotEnvelope>();
    if (!envelope?.payload || !VALID_SHA(envelope.checksum)) {
      throw new HttpError(503, 'Invalid backup snapshot format.');
    }
    if ((await digest(JSON.stringify(envelope.payload))) !== envelope.checksum) {
      throw new HttpError(503, 'Backup snapshot failed SHA-256 integrity check.');
    }
    const p = envelope.payload;
    if (p.tenant_id !== scope.tenantId || p.vault_id !== scope.vaultId) {
      throw new HttpError(403, 'Backup snapshot belongs to a different tenant or vault.');
    }
    if (!Array.isArray(p.heads) || !Array.isArray(p.operations) || !Number.isInteger(p.head_seq)) {
      throw new HttpError(503, 'Invalid backup snapshot format.');
    }
    return envelope;
  }

  /** Every R2 object an active head in the snapshot needs, in a stable order. */
  private restoreTargets(p: BackupSnapshotPayload): HeadRow[] {
    return p.heads.filter(h => h.deleted === 0 && (h.kind === 'note' || h.kind === 'attachment'));
  }

  private async verifyRestoreTarget(scope: VaultScope, head: HeadRow) {
    if (head.kind === 'note') {
      // Full read + SHA-256 check of the immutable revision.
      await this.readRevisionBlob(scope, head.sha);
      return;
    }
    if (!VALID_SHA(head.sha)) throw new HttpError(503, `Backup snapshot has an invalid attachment revision for ${head.path}.`);
    // Attachments can be up to 10 MiB: confirm the content-addressed object exists
    // with the recorded size (HEAD) instead of downloading every byte.
    const bucket = this.bucket();
    let obj = await bucket.head(r2AttachmentKey(scope, head.sha));
    if (!obj && isDefaultScope(scope)) obj = await bucket.head(`vault/attachments/${head.sha}`);
    if (!obj) throw new HttpError(503, `Missing R2 attachment blob for ${head.path}. Restore the bucket from backup first.`);
    if (head.size > 0 && obj.size !== head.size) {
      throw new HttpError(503, `R2 attachment blob for ${head.path} does not match the snapshot size.`);
    }
  }

  private getRestoreJob(): RestoreJob | null {
    const raw = this.getMeta('restore_job');
    if (!raw) return null;
    try {
      return JSON.parse(raw) as RestoreJob;
    } catch {
      return null;
    }
  }

  private restoreStatus() {
    const job = this.getRestoreJob();
    const lastRaw = this.getMeta('restore_last');
    const last = lastRaw ? JSON.parse(lastRaw) : null;
    if (!job) return { status: 'idle' as const, last };
    return {
      status: job.status,
      key: job.key,
      verified: job.next,
      total: job.total,
      started_at: job.started_at,
      updated_at: job.updated_at,
      error: job.error ?? null,
      last,
    };
  }

  /**
   * Starts a rebuild of this coordinator's state from a checksummed R2 backup
   * snapshot. Before anything is replaced, every R2 object the snapshot's active
   * heads need (note revisions and attachment blobs) is verified, in pages of
   * RESTORE_VERIFY_BATCH so the work stays inside Workers Free subrequest limits:
   * a small snapshot finishes in this request; a large one continues on Durable
   * Object alarms (and on POST /rebuild-continue) until it applies or fails.
   *
   * `indexedPaths` are the paths the search mirror (D1) currently holds; any of
   * them missing from the snapshot get an index delete queued on apply.
   */
  private async rebuildFromR2Snapshot(scope: VaultScope, key: string, indexedPaths?: unknown) {
    const envelope = await this.loadBackupSnapshot(scope, key);
    const now = new Date().toISOString();
    const job: RestoreJob = {
      key,
      checksum: envelope.checksum,
      next: 0,
      total: this.restoreTargets(envelope.payload).length,
      status: 'verifying',
      started_at: now,
      updated_at: now,
      transient_failures: 0,
    };
    const paths = Array.isArray(indexedPaths)
      ? [...new Set(indexedPaths.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 1024))]
      : [];
    this.ctx.storage.transactionSync(() => {
      this.setMeta('restore_job', JSON.stringify(job));
      // Stored in parts so a large vault's path list stays well under the SQLite row size limit.
      this.sql().exec("DELETE FROM meta WHERE key LIKE 'restore_indexed_paths%'");
      const parts: string[][] = [[]];
      let size = 0;
      for (const path of paths) {
        if (size + path.length > 256_000) {
          parts.push([]);
          size = 0;
        }
        parts[parts.length - 1].push(path);
        size += path.length + 4;
      }
      parts.forEach((part, i) => this.setMeta(`restore_indexed_paths:${i}`, JSON.stringify(part)));
    });
    return this.continueRestore(scope, envelope, true);
  }

  private async continueRestore(scope: VaultScope, preloaded?: BackupSnapshotEnvelope, rethrow = false) {
    const job = this.getRestoreJob();
    if (!job || job.status !== 'verifying') return { rebuilt: false as const, ...this.restoreStatus() };
    const fail = (message: string) => {
      job.status = 'failed';
      job.error = message;
      job.updated_at = new Date().toISOString();
      this.setMeta('restore_job', JSON.stringify(job));
    };
    let envelope: BackupSnapshotEnvelope;
    try {
      envelope = preloaded ?? (await this.loadBackupSnapshot(scope, job.key));
      if (envelope.checksum !== job.checksum) throw new HttpError(503, 'Backup snapshot changed while it was being restored.');
    } catch (e) {
      if (e instanceof HttpError) {
        fail(e.message);
        if (rethrow) throw e;
        return { rebuilt: false as const, ...this.restoreStatus() };
      }
      return this.retryRestoreLater(job, rethrow, e);
    }
    const targets = this.restoreTargets(envelope.payload);
    const end = Math.min(targets.length, job.next + RESTORE_VERIFY_BATCH);
    for (let i = job.next; i < end; i++) {
      try {
        await this.verifyRestoreTarget(scope, targets[i]);
      } catch (e) {
        if (e instanceof HttpError) {
          fail(e.message);
          if (rethrow) throw e;
          return { rebuilt: false as const, ...this.restoreStatus() };
        }
        job.next = i;
        return this.retryRestoreLater(job, rethrow, e);
      }
    }
    job.next = end;
    job.transient_failures = 0;
    job.updated_at = new Date().toISOString();
    if (end < targets.length) {
      this.setMeta('restore_job', JSON.stringify(job));
      await this.ctx.storage.setAlarm(Date.now() + 250);
      return { rebuilt: false as const, ...this.restoreStatus() };
    }
    return this.applyRestore(envelope, job.key);
  }

  private async retryRestoreLater(job: RestoreJob, rethrow: boolean, err: unknown) {
    job.transient_failures = (job.transient_failures || 0) + 1;
    job.updated_at = new Date().toISOString();
    if (job.transient_failures > RESTORE_MAX_TRANSIENT_RETRIES) {
      job.status = 'failed';
      job.error = 'R2 kept failing while verifying the snapshot. Start the rebuild again.';
      this.setMeta('restore_job', JSON.stringify(job));
      if (rethrow) throw new HttpError(503, job.error);
      return { rebuilt: false as const, ...this.restoreStatus() };
    }
    this.setMeta('restore_job', JSON.stringify(job));
    await this.ctx.storage.setAlarm(Date.now() + 30_000);
    void err;
    return { rebuilt: false as const, ...this.restoreStatus() };
  }

  /**
   * Replaces heads, journal, operations and the index outbox with the snapshot, in
   * one SQLite transaction.
   *  - Every device must re-read a full snapshot: the journal is gone and the
   *    restored heads may be older than what devices already applied. The new head
   *    is moved strictly past every seq the vault or any device has seen, and
   *    min_retained_seq is set to it, so every cursor gets 410 cursor_expired and
   *    the plugin runs snapshot recovery.
   *  - Active snapshot heads are queued for indexing, and every path the mirror may
   *    still hold (previous heads, previous queue rows, D1 paths passed in) that is
   *    not active in the snapshot gets an index delete.
   */
  private applyRestore(envelope: BackupSnapshotEnvelope, key: string) {
    const p = envelope.payload;
    const indexed: string[] = [];
    for (const row of this.sql().exec<{ value: string }>("SELECT value FROM meta WHERE key LIKE 'restore_indexed_paths:%'").toArray()) {
      try { indexed.push(...(JSON.parse(row.value) as string[])); } catch { /* ignore a damaged part */ }
    }
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.sql();
      const oldHead = this.headSeq();
      const maxDevice = sql.exec<{ n: number | null }>('SELECT MAX(ack_seq) AS n FROM devices').toArray()[0]?.n ?? 0;
      const candidates = new Map<string, string>();
      for (const r of sql.exec<{ path: string; kind: string }>('SELECT path, kind FROM heads WHERE deleted = 0').toArray()) candidates.set(r.path, r.kind);
      for (const r of sql.exec<{ path: string; old_path: string | null; kind: string }>('SELECT path, old_path, kind FROM index_outbox').toArray()) {
        if (!candidates.has(r.path)) candidates.set(r.path, r.kind);
        if (r.old_path && !candidates.has(r.old_path)) candidates.set(r.old_path, 'note');
      }
      for (const path of indexed) {
        if (!candidates.has(path)) candidates.set(path, path.toLowerCase().endsWith('.md') ? 'note' : 'attachment');
      }
      const active = new Set<string>();
      const tombstones = new Map<string, string>();
      for (const h of p.heads) {
        if (h.deleted === 0) active.add(h.path);
        else tombstones.set(h.path, h.sha);
      }
      const deletes = [...candidates].filter(([path]) => !active.has(path));

      sql.exec('DELETE FROM heads');
      sql.exec('DELETE FROM journal');
      sql.exec('DELETE FROM operations');
      sql.exec('DELETE FROM index_outbox');
      for (const h of p.heads) {
        sql.exec(
          `INSERT INTO heads(path, path_lower, kind, sha, size, mime, deleted, updated_seq, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          h.path,
          h.path_lower,
          h.kind,
          h.sha,
          h.size,
          h.mime,
          h.deleted,
          h.updated_seq,
          h.updated_at
        );
        if (h.deleted === 0) {
          sql.exec(
            `INSERT OR REPLACE INTO index_outbox(seq, path, kind, sha, deleted, attempts, next_retry_at, last_error)
             VALUES (?, ?, ?, ?, 0, 0, 0, NULL)`,
            h.updated_seq,
            h.path,
            h.kind,
            h.sha
          );
        }
      }
      for (const op of p.operations) {
        sql.exec(
          `INSERT INTO operations(op_id, seq, path, old_path, kind, sha, deleted, fingerprint, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          op.op_id,
          op.seq,
          op.path,
          op.old_path,
          op.kind,
          op.sha,
          op.deleted,
          op.fingerprint,
          op.at
        );
      }
      // Index deletes take seqs above everything restored, so they sort after the
      // restored heads and are never mistaken for an older change.
      let seq = Math.max(oldHead, p.head_seq, maxDevice);
      for (const [path, kind] of deletes) {
        seq++;
        sql.exec(
          `INSERT INTO index_outbox(seq, path, kind, sha, deleted, attempts, next_retry_at, last_error)
           VALUES (?, ?, ?, ?, 1, 0, 0, NULL)`,
          seq,
          path,
          kind,
          tombstones.get(path) ?? ''
        );
      }
      const newHead = seq + 1;
      // Future journal inserts must strictly exceed the new head.
      sql.exec(`DELETE FROM sqlite_sequence WHERE name = 'journal'`);
      sql.exec(`INSERT INTO sqlite_sequence(name, seq) VALUES ('journal', ?)`, newHead);
      this.setMeta('head_seq', String(newHead));
      this.setMeta('min_retained_seq', String(newHead));
      this.setMeta('migrated_from_manifest', `rebuilt:${envelope.checksum.slice(0, 16)}`);
      sql.exec("DELETE FROM meta WHERE key = 'restore_job' OR key LIKE 'restore_indexed_paths%'");
      const summary = {
        rebuilt: true as const,
        head_seq: newHead,
        snapshot_head_seq: p.head_seq,
        min_retained_seq: newHead,
        heads_count: p.heads.length,
        operations_count: p.operations.length,
        verified_objects: this.restoreTargets(p).length,
        index_deletes_queued: deletes.length,
      };
      this.setMeta('restore_last', JSON.stringify({ ...summary, key, applied_at: new Date().toISOString() }));
      return summary;
    });
    return result;
  }

  /** Continues a paged snapshot restore. Never throws, so the alarm is not retried blindly. */
  async alarm() {
    try {
      this.ensureSchema();
      const job = this.getRestoreJob();
      if (!job || job.status !== 'verifying') return;
      const pinned = this.getMeta('scope');
      if (!pinned) return;
      const [tenantId, vaultId] = pinned.split(':');
      await this.continueRestore(validateScope({ tenantId, vaultId }));
    } catch {
      // continueRestore records failures on the job; nothing else to do here.
    }
  }

  private async writeAttachment(
    scope: VaultScope,
    opId: string,
    path: string,
    bytes: Uint8Array,
    mime: string | null,
    expectedSha: string | null
  ): Promise<RemoteAttachment & { seq: number; operation_id: string }> {
    this.allowedAttachment(path);
    if (!VALID_OP_ID(opId)) throw new HttpError(400, 'Invalid operation ID.');
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new HttpError(413, 'Attachments must be at most 10 MiB.');
    if (expectedSha !== null && !VALID_SHA(expectedSha)) throw new HttpError(400, 'Invalid expected attachment SHA.');
    const meta = attachmentMeta(path)!;
    const contentType = mime?.split(';')[0].trim() || meta.mime;
    const sha = await digestBytes(bytes);
    const at = new Date().toISOString();
    const fingerprint = await digest(JSON.stringify(['attachment_put', path, expectedSha, sha, contentType]));

    const existing = this.getOperation(opId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new HttpError(409, 'Operation ID already used for different parameters.');
      return { path, sha: existing.sha, size: bytes.byteLength, type: meta.type, mime: contentType, seq: existing.seq, operation_id: opId };
    }

    await this.bucket().put(r2AttachmentKey(scope, sha), bytes, {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
      httpMetadata: { contentType },
    });

    const seq = this.ctx.storage.transactionSync(() => {
      const sql = this.sql();
      const cur = this.getHead(path, 'attachment');
      const liveSha = cur && !cur.deleted ? cur.sha : null;
      if (liveSha !== expectedSha) throw new HttpError(409, 'The attachment changed on another device.');
      const collision = sql
        .exec<{ path: string }>(
          `SELECT path FROM heads WHERE kind = 'attachment' AND deleted = 0 AND path_lower = ? AND path != ?`,
          path.toLowerCase(),
          path
        )
        .toArray();
      if (collision.length) {
        throw new HttpError(409, 'An attachment with this filename already exists (ignoring case).');
      }
      sql.exec(
        `INSERT INTO journal(op_id, kind, path, old_path, sha, prev_sha, size, mime, deleted, at)
         VALUES (?, 'attachment_put', ?, NULL, ?, ?, ?, ?, 0, ?)`,
        opId,
        path,
        sha,
        cur?.sha ?? null,
        bytes.byteLength,
        contentType,
        at
      );
      const nextSeq = sql.exec<{ seq: number }>('SELECT last_insert_rowid() AS seq').toArray()[0].seq;
      sql.exec(
        `INSERT OR REPLACE INTO heads(path, path_lower, kind, sha, size, mime, deleted, updated_seq, updated_at)
         VALUES (?, ?, 'attachment', ?, ?, ?, 0, ?, ?)`,
        path,
        path.toLowerCase(),
        sha,
        bytes.byteLength,
        contentType,
        nextSeq,
        at
      );
      sql.exec(
        `INSERT INTO operations(op_id, seq, path, old_path, kind, sha, deleted, fingerprint, at)
         VALUES (?, ?, ?, NULL, 'attachment_put', ?, 0, ?, ?)`,
        opId,
        nextSeq,
        path,
        sha,
        fingerprint,
        at
      );
      this.supersedeOutbox('attachment', [path]);
      sql.exec(
        `INSERT OR REPLACE INTO index_outbox(seq, path, kind, sha, deleted, attempts, next_retry_at, last_error)
         VALUES (?, ?, 'attachment', ?, 0, 0, 0, NULL)`,
        nextSeq,
        path,
        sha
      );
      this.setMeta('head_seq', String(nextSeq));
      return nextSeq;
    });

    return { path, sha, size: bytes.byteLength, type: meta.type, mime: contentType, seq, operation_id: opId };
  }

  private async pruneOldBackups(scope: VaultScope, keep = MAX_RETAINED_BACKUPS): Promise<number> {
    const safeKeep = Math.max(1, Math.min(365, Math.floor(keep || MAX_RETAINED_BACKUPS)));
    const prefix = `${r2Prefix(scope)}/backups/snapshot-`;
    const objects: { key: string; uploadedMs: number }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const listed = await this.bucket().list({ prefix, limit: 200, ...(cursor ? { cursor } : {}) });
      for (const obj of listed.objects) {
        objects.push({ key: obj.key, uploadedMs: obj.uploaded ? obj.uploaded.getTime() : 0 });
      }
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }
    if (objects.length <= safeKeep) return 0;
    objects.sort((a, b) => (b.uploadedMs - a.uploadedMs) || b.key.localeCompare(a.key));
    const victims = objects.slice(safeKeep).map(o => o.key);
    for (let i = 0; i < victims.length; i += 100) {
      await this.bucket().delete(victims.slice(i, i + 100));
    }
    return victims.length;
  }

  private async runMaintenance(scope: VaultScope, force = false, nowMs = Date.now(), retainBackups = MAX_RETAINED_BACKUPS) {
    const headSeq = this.headSeq();
    const lastBackupSeq = Number(this.getMeta('last_backup_seq') || '0');
    const lastBackupAt = this.getMeta('last_backup_at');
    const due = force || !lastBackupAt || nowMs - Date.parse(lastBackupAt) >= DAILY_BACKUP_MS;
    let backup: { key: string; checksum: string; head_seq: number } | null = null;
    if (due && headSeq > lastBackupSeq) {
      const snap = await this.exportSnapshotToR2(scope);
      this.setMeta('last_backup_seq', String(snap.head_seq));
      this.setMeta('last_backup_at', new Date(nowMs).toISOString());
      backup = { key: snap.key, checksum: snap.checksum, head_seq: snap.head_seq };
    }
    const prunedBackups = due ? await this.pruneOldBackups(scope, retainBackups) : 0;
    const compacted = due ? this.compactJournal(30, 50000, nowMs) : { compacted: 0, pruned_operations: 0, min_retained_seq: Number(this.getMeta('min_retained_seq') || '0') };
    const receiptsPruned = due ? this.pruneReceipts() : 0;
    return { ran_backup: backup !== null, backup, pruned_backups: prunedBackups, compacted, receipts_pruned: receiptsPruned };
  }

  async fetch(request: Request): Promise<Response> {
    try {
      this.ensureSchema();
      const url = new URL(request.url);
      const scope = this.pinScope({
        tenantId: request.headers.get('X-Tenant-Id') || 'default',
        vaultId: request.headers.get('X-Vault-Id') || 'default',
      });

      if (url.pathname === '/migrate' && request.method === 'POST') {
        return Response.json(await this.ensureMigrated(scope));
      }

      // Ensure legacy manifest is imported transparently for default scope before serving requests.
      if (!url.pathname.startsWith('/rebuild-')) {
        await this.ensureMigrated(scope);
      }

      if (url.pathname === '/mutate' && request.method === 'POST') {
        const body = (await request.json()) as VaultMutationInput;
        return Response.json(await this.mutate(scope, body));
      }
      if (url.pathname === '/push' && request.method === 'POST') {
        const body = (await request.json()) as { operations: VaultMutationInput[] };
        return Response.json(await this.pushBatch(scope, body.operations));
      }
      if (url.pathname === '/read' && request.method === 'GET') {
        return Response.json(await this.readNote(scope, url.searchParams.get('path') || ''));
      }
      if (url.pathname === '/list' && request.method === 'GET') {
        return Response.json(this.listNotes());
      }
      if (url.pathname === '/history' && request.method === 'GET') {
        return Response.json(await this.history(scope, url.searchParams.get('path') || '', Number(url.searchParams.get('limit') || '20')));
      }
      if (url.pathname === '/revision' && request.method === 'GET') {
        return Response.json(await this.readRevision(scope, url.searchParams.get('path') || '', url.searchParams.get('sha') || ''));
      }
      if (url.pathname === '/deliveries' && request.method === 'GET') {
        const afterSeq = url.searchParams.get('after_seq');
        const after = afterSeq !== null ? { seq: Number(afterSeq), id: url.searchParams.get('after_id') || '' } : undefined;
        return Response.json(this.deliveryQueue(Number(url.searchParams.get('offset') || '0'), Number(url.searchParams.get('limit') || '50'), after));
      }
      if (url.pathname === '/cursor' && request.method === 'POST') {
        const body = (await request.json()) as { device_id: string; ack_seq: number };
        return Response.json(this.updateCursor(body.device_id, body.ack_seq));
      }
      if (url.pathname === '/attachments' && request.method === 'GET') {
        return Response.json(this.listAttachments());
      }
      if (url.pathname === '/attachment' && request.method === 'GET') {
        const item = await this.readAttachment(scope, url.searchParams.get('path') || '');
        return new Response(item.bytes, {
          headers: {
            'Content-Type': item.mime,
            'X-Attachment-Sha': item.sha,
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      if (url.pathname === '/attachment' && request.method === 'DELETE') {
        const body = (await request.json()) as { operation_id?: string; path: string; expected_sha: string };
        return Response.json(this.removeAttachment(body.operation_id || crypto.randomUUID(), body.path, body.expected_sha));
      }
      if (url.pathname === '/delta' && request.method === 'GET') {
        const cursor = Number(url.searchParams.get('cursor') || '0');
        const limit = Number(url.searchParams.get('limit') || '200');
        const res = this.delta(cursor, limit);
        if (res.expired) return Response.json(res, { status: 410 });
        return Response.json(res);
      }
      if (url.pathname === '/snapshot' && request.method === 'GET') {
        const after = url.searchParams.get('after_path') || '';
        const limit = Number(url.searchParams.get('limit') || '500');
        const seqParam = url.searchParams.get('snapshot_seq');
        const reqSeq = seqParam !== null ? Number(seqParam) : undefined;
        return Response.json(this.snapshotPage(after, limit, reqSeq));
      }
      if (url.pathname === '/compact' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { retain_days?: number; retain_events?: number; now_ms?: number };
        return Response.json(this.compactJournal(body.retain_days, body.retain_events, body.now_ms));
      }
      if (url.pathname === '/ack' && request.method === 'POST') {
        const body = (await request.json()) as { operation_id: string; device_id: string; sha: string; status: 'applied' | 'conflict'; ack_seq?: number };
        return Response.json(this.acknowledgeReceipt(body.operation_id, body.device_id, body.sha, body.status, body.ack_seq));
      }
      if (url.pathname === '/status' && request.method === 'GET') {
        return Response.json(this.operationStatus(url.searchParams.get('operation_id') || ''));
      }
      if (url.pathname === '/export-snapshot' && request.method === 'POST') {
        return Response.json(await this.exportSnapshotToR2(scope));
      }
      if (url.pathname === '/rebuild-snapshot' && request.method === 'POST') {
        const body = (await request.json()) as { key: string; indexed_paths?: string[] };
        return Response.json(await this.rebuildFromR2Snapshot(scope, body.key, body.indexed_paths));
      }
      if (url.pathname === '/rebuild-continue' && request.method === 'POST') {
        return Response.json(await this.continueRestore(scope));
      }
      if (url.pathname === '/rebuild-status' && request.method === 'GET') {
        return Response.json(this.restoreStatus());
      }
      if (url.pathname === '/outbox' && request.method === 'GET') {
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || '16')));
        const now = Date.now();
        const rows = this.annotateOutbox(
          this.sql()
            .exec<OutboxRow>('SELECT * FROM index_outbox WHERE attempts < ? AND next_retry_at <= ? ORDER BY seq ASC LIMIT ?', MAX_INDEX_ATTEMPTS, now, limit)
            .toArray()
        );
        const total = this.sql().exec<{ n: number }>('SELECT COUNT(*) AS n FROM index_outbox WHERE attempts < ?', MAX_INDEX_ATTEMPTS).toArray()[0]?.n ?? 0;
        const readyPending = this.sql().exec<{ n: number }>('SELECT COUNT(*) AS n FROM index_outbox WHERE attempts < ? AND next_retry_at <= ?', MAX_INDEX_ATTEMPTS, now).toArray()[0]?.n ?? 0;
        const deferredRow = this.sql().exec<{ n: number; next_at: number | null }>('SELECT COUNT(*) AS n, MIN(next_retry_at) AS next_at FROM index_outbox WHERE attempts < ? AND next_retry_at > ?', MAX_INDEX_ATTEMPTS, now).toArray()[0];
        const deadLetters = this.sql().exec<{ n: number }>('SELECT COUNT(*) AS n FROM index_outbox WHERE attempts >= ?', MAX_INDEX_ATTEMPTS).toArray()[0]?.n ?? 0;
        return Response.json({
          items: rows,
          total_pending: total,
          ready_pending: readyPending,
          deferred_count: deferredRow?.n ?? 0,
          next_retry_at: deferredRow?.next_at ?? null,
          dead_letter_count: deadLetters,
          head_seq: this.headSeq(),
        });
      }
      if (url.pathname === '/outbox/ack' && request.method === 'POST') {
        const body = (await request.json()) as { seq: number };
        this.sql().exec('DELETE FROM index_outbox WHERE seq = ?', body.seq);
        return Response.json({ acked: true });
      }
      if (url.pathname === '/outbox/fail' && request.method === 'POST') {
        const body = (await request.json()) as { seq: number; error: string; preserve_attempts?: boolean; defer_until_ms?: number };
        const row = this.sql().exec<{ attempts: number }>('SELECT attempts FROM index_outbox WHERE seq = ?', body.seq).toArray()[0];
        const prevAttempts = row?.attempts ?? 0;
        const preserveAttempts = Boolean(body.preserve_attempts);
        const attempts = preserveAttempts ? prevAttempts : prevAttempts + 1;
        const deadLettered = !preserveAttempts && attempts >= MAX_INDEX_ATTEMPTS;
        const backoffMs = Math.min(300_000, Math.pow(2, Math.min(attempts, 6)) * 5_000);
        const nextRetryAt = preserveAttempts
          ? Math.max(Date.now() + 60_000, typeof body.defer_until_ms === 'number' && Number.isFinite(body.defer_until_ms) ? body.defer_until_ms : Date.now() + 900_000)
          : Date.now() + backoffMs;
        this.sql().exec(
          'UPDATE index_outbox SET attempts = ?, next_retry_at = ?, last_error = ? WHERE seq = ?',
          attempts,
          nextRetryAt,
          String(body.error || 'Index failed').slice(0, 200),
          body.seq
        );
        return Response.json({ attempts, dead_lettered: deadLettered, deferred: preserveAttempts, next_retry_at: nextRetryAt });
      }
      if (url.pathname === '/outbox/retry-dead' && request.method === 'POST') {
        const retried = this.ctx.storage.transactionSync(() => {
          const sql = this.sql();
          const n = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM index_outbox WHERE attempts >= ?', MAX_INDEX_ATTEMPTS).toArray()[0]?.n ?? 0;
          sql.exec('UPDATE index_outbox SET attempts = 0, next_retry_at = 0, last_error = NULL WHERE attempts >= ?', MAX_INDEX_ATTEMPTS);
          // An explicit retry also releases quota deferrals; a still-exhausted quota just defers again.
          sql.exec('UPDATE index_outbox SET next_retry_at = 0 WHERE attempts < ? AND next_retry_at > ?', MAX_INDEX_ATTEMPTS, Date.now());
          return n;
        });
        return Response.json({ retried });
      }
      if (url.pathname === '/maintenance' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { force?: boolean; now_ms?: number; retain_backups?: number };
        return Response.json(await this.runMaintenance(scope, Boolean(body.force), body.now_ms, body.retain_backups));
      }
      if (url.pathname === '/stats' && request.method === 'GET') {
        const now = Date.now();
        const activeNotes = this.sql().exec<{ n: number }>(`SELECT COUNT(*) AS n FROM heads WHERE kind = 'note' AND deleted = 0`).toArray()[0]?.n ?? 0;
        const journalCount = this.sql().exec<{ n: number }>('SELECT COUNT(*) AS n FROM journal').toArray()[0]?.n ?? 0;
        const operationsCount = this.sql().exec<{ n: number }>('SELECT COUNT(*) AS n FROM operations').toArray()[0]?.n ?? 0;
        const outboxCount = this.sql().exec<{ n: number }>('SELECT COUNT(*) AS n FROM index_outbox WHERE attempts < ?', MAX_INDEX_ATTEMPTS).toArray()[0]?.n ?? 0;
        const deferredRow = this.sql().exec<{ n: number; next_at: number | null }>('SELECT COUNT(*) AS n, MIN(next_retry_at) AS next_at FROM index_outbox WHERE attempts < ? AND next_retry_at > ?', MAX_INDEX_ATTEMPTS, now).toArray()[0];
        const deadLetters = this.sql().exec<{ n: number }>('SELECT COUNT(*) AS n FROM index_outbox WHERE attempts >= ?', MAX_INDEX_ATTEMPTS).toArray()[0]?.n ?? 0;
        return Response.json({
          scope,
          head_seq: this.headSeq(),
          min_retained_seq: Number(this.getMeta('min_retained_seq') || '0'),
          active_notes: activeNotes,
          journal_entries: journalCount,
          operations_count: operationsCount,
          outbox_pending: outboxCount,
          outbox_deferred: deferredRow?.n ?? 0,
          next_retry_at: deferredRow?.next_at ?? null,
          dead_letter_count: deadLetters,
          backup_retention_count: MAX_RETAINED_BACKUPS,
          last_backup_at: this.getMeta('last_backup_at'),
          last_backup_seq: Number(this.getMeta('last_backup_seq') || '0'),
          schema_version: Number(this.getMeta('schema_version') || '1'),
        });
      }
      if (url.pathname === '/attachment' && request.method === 'PUT') {
        const attPath = url.searchParams.get('path') || '';
        const opId = request.headers.get('X-Operation-Id') || '';
        const expected = request.headers.get('X-Expected-Sha')?.trim() || null;
        const bytes = new Uint8Array(await request.arrayBuffer());
        return Response.json(await this.writeAttachment(scope, opId, attPath, bytes, request.headers.get('Content-Type'), expected));
      }

      return Response.json({ error: 'Not found.' }, { status: 404 });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const message = e instanceof HttpError ? e.message : 'Vault coordinator error.';
      return Response.json({ error: message }, { status });
    }
  }
}
