import { attachmentPath, HttpError, included, includedAttachment, notePath, PUSH_BATCH_TARGET_BYTES, type RemoteAttachment, type RemoteNote } from '../shared';
import type { Env } from './types';
import type { Delivery, OperationInput } from './r2';
import { DEFAULT_VAULT_SCOPE, r2RevisionKey, validateScope, vaultDoName, type JournalEvent, type VaultMutationInput, type VaultScope } from './vault-do';

export const FREE_TIER_SYNC_LIMITS = {
  max_push_batch: 20,
  max_push_bytes: PUSH_BATCH_TARGET_BYTES,
  max_delta_limit: 250,
  max_snapshot_limit: 500,
} as const;

export type DeliveryQueuePage = {
  deliveries: (Delivery & { seq?: number })[];
  next_offset: number | null;
  next_after_seq?: number;
  next_after_id?: string;
  has_more?: boolean;
};

export type RebuildResult =
  | { rebuilt: true; head_seq: number; snapshot_head_seq: number; min_retained_seq: number; heads_count: number; operations_count: number; verified_objects: number; index_deletes_queued: number }
  | { rebuilt: false; status: 'idle' | 'verifying' | 'failed'; verified?: number; total?: number; error?: string | null; [key: string]: unknown };

export interface TrackedR2Vault {
  readonly excluded: string[];
  allowed(path: string): string;
  list(): Promise<{ commit: string; notes: RemoteNote[] }>;
  blob(sha: string): Promise<string>;
  read(path: string): Promise<{ path: string; sha: string; content: string; commit: string }>;
  write(path: string, content: string, expectedSha: string | null): Promise<{ path: string; sha: string; commit: string }>;
  remove(path: string, expectedSha: string): Promise<{ path: string; deleted: true; commit: string }>;
  operate(input: OperationInput): Promise<Record<string, unknown>>;
  deliveryQueue(offset?: number, limit?: number, after?: { seq: number; id: string }): Promise<DeliveryQueuePage>;
  acknowledge(id: string, device: string, sha: string, status: 'applied' | 'conflict'): Promise<{ acknowledged: true }>;
  operationStatus(id: string): Promise<{
    id: string;
    path: string;
    sha: string;
    deleted: boolean;
    at: string;
    cloud_committed: true;
    current: boolean;
    delivery: string;
    applied_devices: string[];
    conflict_devices: string[];
    [key: string]: unknown;
  }>;
  history(path: string, limit?: number): Promise<{ path: string; versions: { sha: string; at: string; deleted: boolean; content: string | null }[]; truncated: boolean }>;
  readRevision(path: string, targetSha: string): Promise<{ path: string; sha: string; at: string; deleted: boolean; content: string | null }>;
  listAttachments(): Promise<{ commit: string; attachments: RemoteAttachment[]; total_bytes: number }>;
  readAttachment(path: string): Promise<{ path: string; sha: string; size: number; mime: string; bytes: ArrayBuffer }>;
  writeAttachment(path: string, bytes: Uint8Array, mime: string | null, expectedSha: string | null): Promise<RemoteAttachment & { commit: string }>;
  removeAttachment(path: string, expectedSha: string): Promise<{ path: string; deleted: true; commit: string }>;
}

export function isTrackedR2Vault(v: unknown): v is TrackedR2Vault {
  return Boolean(v && typeof v === 'object' && 'operate' in v && 'operationStatus' in v && 'readRevision' in v);
}

/**
 * Client wrapper around the per-vault SQLite Durable Object (`VaultCoordinator`).
 * Implements the full `TrackedR2Vault` contract plus cursor-based delta sync methods.
 */
export class DurableVaultClient implements TrackedR2Vault {
  readonly excluded: string[];
  readonly scope: VaultScope;
  private stub: DurableObjectStub;
  private bucket: R2Bucket;

  constructor(env: Env, scope: VaultScope = DEFAULT_VAULT_SCOPE) {
    if (!env.VAULT) throw new HttpError(503, 'Vault coordinator binding is not configured.');
    if (!env.VAULT_R2) throw new HttpError(503, 'R2 vault is not configured.');
    this.scope = validateScope(scope);
    this.stub = env.VAULT.get(env.VAULT.idFromName(vaultDoName(this.scope)));
    this.bucket = env.VAULT_R2;
    this.excluded = (env.EXCLUDED_PREFIXES || '').split('\n').map(s => s.trim()).filter(Boolean);
  }

  allowed(path: string): string {
    notePath(path);
    if (!included(path, this.excluded)) throw new HttpError(403, 'This path is excluded from the vault.');
    return path;
  }

  allowedAttachment(path: string): string {
    attachmentPath(path);
    if (!includedAttachment(path, this.excluded)) throw new HttpError(403, 'This attachment path is excluded from the vault.');
    return path;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'X-Tenant-Id': this.scope.tenantId,
      'X-Vault-Id': this.scope.vaultId,
      ...extra,
    };
  }

  private async json<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const res = await this.stub.fetch('https://vault.internal' + path, {
      method,
      headers: this.headers(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json()) as any;
    if (!res.ok) throw new HttpError(res.status, data?.error || `Vault request failed (${res.status}).`);
    return data as T;
  }

  async list(): Promise<{ commit: string; notes: RemoteNote[] }> {
    return this.json('/list');
  }

  async blob(sha: string): Promise<string> {
    let obj = await this.bucket.get(r2RevisionKey(this.scope, sha));
    if (!obj && this.scope.tenantId === 'default' && this.scope.vaultId === 'default') {
      obj = await this.bucket.get(`vault/revisions/${sha}.json`);
    }
    if (!obj) throw new HttpError(503, 'Missing R2 revision. Restore from backup.');
    const rev = (await obj.json()) as { path: string; content: string | null };
    this.allowed(rev.path);
    if (rev.content === null) throw new HttpError(404, 'Note was deleted.');
    return rev.content;
  }

  async read(path: string) {
    const res = await this.json<{ path: string; sha: string; content: string; commit: string }>('/read?path=' + encodeURIComponent(path));
    return res;
  }

  async write(path: string, content: string, expectedSha: string | null) {
    const res = await this.json<{ path: string; sha: string; seq: number }>('/mutate', 'POST', {
      op_id: crypto.randomUUID(),
      kind: 'write',
      path,
      expected_sha: expectedSha,
      content,
    } satisfies VaultMutationInput);
    return { path: res.path, sha: res.sha, commit: String(res.seq) };
  }

  async remove(path: string, expectedSha: string) {
    const res = await this.json<{ path: string; deleted: true; seq: number }>('/mutate', 'POST', {
      op_id: crypto.randomUUID(),
      kind: 'delete',
      path,
      expected_sha: expectedSha,
    } satisfies VaultMutationInput);
    return { path: res.path, deleted: true as const, commit: String(res.seq) };
  }

  async operate(input: OperationInput) {
    return this.json<Record<string, unknown>>('/mutate', 'POST', {
      op_id: input.id,
      kind: input.kind,
      path: input.path,
      expected_sha: input.expected,
      content: input.content,
      revision: input.revision,
    } satisfies VaultMutationInput);
  }

  async deliveryQueue(offset = 0, limit = 50, after?: { seq: number; id: string }) {
    const q = after
      ? `after_seq=${after.seq}&after_id=${encodeURIComponent(after.id)}&limit=${limit}`
      : `offset=${offset}&limit=${limit}`;
    return this.json<DeliveryQueuePage>(`/deliveries?${q}`);
  }

  async acknowledge(id: string, device: string, sha: string, status: 'applied' | 'conflict') {
    return this.json<{ acknowledged: true }>('/ack', 'POST', { operation_id: id, device_id: device, sha, status });
  }

  async operationStatus(id: string) {
    return this.json<any>('/status?operation_id=' + encodeURIComponent(id));
  }

  async history(path: string, limit = 20) {
    return this.json<any>(`/history?path=${encodeURIComponent(path)}&limit=${limit}`);
  }

  async readRevision(path: string, targetSha: string) {
    return this.json<any>(`/revision?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(targetSha)}`);
  }

  async listAttachments() {
    return this.json<{ commit: string; attachments: RemoteAttachment[]; total_bytes: number }>('/attachments');
  }

  async readAttachment(path: string) {
    const res = await this.stub.fetch('https://vault.internal/attachment?path=' + encodeURIComponent(path), {
      headers: this.headers(),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new HttpError(res.status, err.error || `Attachment read failed (${res.status}).`);
    }
    const bytes = await res.arrayBuffer();
    return {
      path,
      sha: res.headers.get('X-Attachment-Sha') || '',
      size: bytes.byteLength,
      mime: res.headers.get('Content-Type') || 'application/octet-stream',
      bytes,
    };
  }

  async writeAttachment(path: string, bytes: Uint8Array, mime: string | null, expectedSha: string | null) {
    const res = await this.stub.fetch('https://vault.internal/attachment?path=' + encodeURIComponent(path), {
      method: 'PUT',
      headers: this.headers({
        'Content-Type': mime || 'application/octet-stream',
        'X-Operation-Id': crypto.randomUUID(),
        ...(expectedSha ? { 'X-Expected-Sha': expectedSha } : {}),
      }),
      body: bytes.slice().buffer,
    });
    const data = (await res.json()) as any;
    if (!res.ok) throw new HttpError(res.status, data?.error || `Attachment write failed (${res.status}).`);
    return { ...data, commit: String(data.seq) };
  }

  async removeAttachment(path: string, expectedSha: string) {
    return this.json<{ path: string; deleted: true; commit: string }>('/attachment', 'DELETE', {
      operation_id: crypto.randomUUID(),
      path,
      expected_sha: expectedSha,
    });
  }

  // Delta sync endpoints
  async delta(cursor: number, limit = 100): Promise<
    | { expired: false; events: JournalEvent[]; next_cursor: number; has_more: boolean; head_seq: number }
    | { expired: true; code: 'cursor_expired'; min_cursor: number; head_seq: number }
  > {
    const safeLimit = Math.max(1, Math.min(FREE_TIER_SYNC_LIMITS.max_delta_limit, Math.floor(limit || 100)));
    const res = await this.stub.fetch(`https://vault.internal/delta?cursor=${cursor}&limit=${safeLimit}`, {
      headers: this.headers(),
    });
    const data = (await res.json()) as any;
    if (res.status === 410) return { expired: true, code: 'cursor_expired', min_cursor: data.min_cursor, head_seq: data.head_seq };
    if (!res.ok) throw new HttpError(res.status, data?.error || `Delta sync failed (${res.status}).`);
    return data;
  }

  async push(operations: VaultMutationInput[]) {
    return this.json<{ head_seq: number; results: any[] }>('/push', 'POST', { operations });
  }

  async snapshot(afterPath = '', limit = 200, snapshotSeq?: number) {
    const safeLimit = Math.max(1, Math.min(FREE_TIER_SYNC_LIMITS.max_snapshot_limit, Math.floor(limit || 200)));
    const params = new URLSearchParams({ after_path: afterPath, limit: String(safeLimit) });
    if (snapshotSeq !== undefined) params.set('snapshot_seq', String(snapshotSeq));
    return this.json<{ snapshot_seq: number; notes: RemoteNote[]; next_after: string | null; has_more: boolean }>('/snapshot?' + params.toString());
  }

  async setCursor(deviceId: string, ackSeq: number) {
    return this.json<{ device_id: string; ack_seq: number; head_seq: number }>('/cursor', 'POST', { device_id: deviceId, ack_seq: ackSeq });
  }

  async exportBackupSnapshot() {
    return this.json<{ key: string; checksum: string; head_seq: number; heads_count: number; operations_count: number }>('/export-snapshot', 'POST');
  }

  /**
   * Starts (or restarts) a rebuild from an R2 backup snapshot. `rebuilt: true` when
   * it finished in this request; otherwise it is still verifying R2 objects in pages
   * and continues on its own (see rebuildStatus / continueRebuild).
   */
  async rebuildFromBackupSnapshot(key: string, indexedPaths?: string[]) {
    return this.json<RebuildResult>('/rebuild-snapshot', 'POST', { key, ...(indexedPaths ? { indexed_paths: indexedPaths } : {}) });
  }

  async continueRebuild() {
    return this.json<RebuildResult>('/rebuild-continue', 'POST', {});
  }

  async rebuildStatus() {
    return this.json<Record<string, unknown> & { status: 'idle' | 'verifying' | 'failed' }>('/rebuild-status');
  }

  async stats() {
    return this.json<Record<string, unknown>>('/stats');
  }

  async outbox(limit = 8): Promise<{
    items: { seq: number; path: string; old_path: string | null; kind: 'note' | 'attachment'; sha: string; deleted: number; attempts: number; superseded?: boolean }[];
    total_pending: number;
    ready_pending: number;
    deferred_count: number;
    next_retry_at: number | null;
    dead_letter_count: number;
    head_seq: number;
  }> {
    return this.json(`/outbox?limit=${Math.max(1, Math.min(32, limit))}`);
  }

  async ackOutbox(seq: number) {
    return this.json<{ acked: true }>('/outbox/ack', 'POST', { seq });
  }

  async failOutbox(seq: number, error: string, options?: { preserve_attempts?: boolean; defer_until_ms?: number }) {
    return this.json<{ attempts: number; dead_lettered: boolean; deferred?: boolean; next_retry_at: number }>('/outbox/fail', 'POST', {
      seq,
      error,
      ...(options?.preserve_attempts ? { preserve_attempts: true } : {}),
      ...(options?.defer_until_ms !== undefined ? { defer_until_ms: options.defer_until_ms } : {}),
    });
  }

  /** Re-queue dead-lettered items with a fresh attempt budget and release quota deferrals. */
  async retryDeadLetters() {
    return this.json<{ retried: number }>('/outbox/retry-dead', 'POST', {});
  }

  async runMaintenance(force = false, nowMs?: number, retainBackups?: number) {
    return this.json<{
      ran_backup: boolean;
      backup: { key: string; checksum: string; head_seq: number } | null;
      pruned_backups: number;
      compacted: { compacted: number; pruned_operations?: number; min_retained_seq: number };
    }>(
      '/maintenance',
      'POST',
      { force, ...(nowMs !== undefined ? { now_ms: nowMs } : {}), ...(retainBackups !== undefined ? { retain_backups: retainBackups } : {}) }
    );
  }
}
