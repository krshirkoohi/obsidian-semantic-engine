import { describe, it, expect } from 'vitest';
import { harness } from './helpers';
import { R2Vault } from '../src/worker/r2';
import { r2RevisionKey, vaultDoName, type VaultScope } from '../src/worker/vault-do';
import type { Env } from '../src/worker/types';

function doClient(bindings: Record<string, unknown>, scope: VaultScope = { tenantId: 'default', vaultId: 'default' }, doNameOverride?: string) {
  const ns = bindings.VAULT as DurableObjectNamespace;
  const stub = ns.get(ns.idFromName(doNameOverride ?? vaultDoName(scope)));
  const call = async (path: string, method = 'GET', body?: unknown, headerOverrides: Record<string, string> = {}) => {
    const res = await stub.fetch('https://vault.internal' + path, {
      method,
      headers: {
        'X-Tenant-Id': scope.tenantId,
        'X-Vault-Id': scope.vaultId,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headerOverrides,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json()) as any };
  };
  return { stub, call };
}

describe('Phase 1: VaultCoordinator SQLite DO durability, journal, recovery and tenant isolation', () => {
  it('commits ordered journal ops, handles idempotent retries, case-only renames, soft deletes and restores without erasing R2 history', async () => {
    const h = await harness('r2');
    try {
      const scope: VaultScope = { tenantId: 'default', vaultId: 'default' };
      const v = doClient(h.bindings, scope);
      const r2 = h.bindings.VAULT_R2 as R2Bucket;

      // Create
      const c1 = await v.call('/mutate', 'POST', {
        op_id: 'phase1-create-000001',
        kind: 'write',
        path: 'alpha.md',
        expected_sha: null,
        content: '# Alpha\nInitial content.',
      });
      expect(c1.status).toBe(200);
      expect(c1.data.seq).toBe(1);

      // Idempotent replay
      const replay = await v.call('/mutate', 'POST', {
        op_id: 'phase1-create-000001',
        kind: 'write',
        path: 'alpha.md',
        expected_sha: null,
        content: '# Alpha\nInitial content.',
      });
      expect(replay.status).toBe(200);
      expect(replay.data.replayed).toBe(true);
      expect(replay.data.sha).toBe(c1.data.sha);
      expect(replay.data.seq).toBe(1);

      // Reused op_id with tampered parameters -> 409
      const tampered = await v.call('/mutate', 'POST', {
        op_id: 'phase1-create-000001',
        kind: 'write',
        path: 'alpha.md',
        expected_sha: null,
        content: '# Tampered',
      });
      expect(tampered.status).toBe(409);

      // Append
      const app = await v.call('/mutate', 'POST', {
        op_id: 'phase1-append-000002',
        kind: 'append',
        path: 'alpha.md',
        expected_sha: c1.data.sha,
        content: '\nAppended line.',
      });
      expect(app.status).toBe(200);
      expect(app.data.seq).toBe(2);

      // Stale edit rejected with 409
      const stale = await v.call('/mutate', 'POST', {
        op_id: 'phase1-stale-0000003',
        kind: 'write',
        path: 'alpha.md',
        expected_sha: c1.data.sha,
        content: 'stale overwrite',
      });
      expect(stale.status).toBe(409);

      // Case-only rename (alpha.md -> Alpha.md) succeeds atomically without 409
      const ren = await v.call('/mutate', 'POST', {
        op_id: 'phase1-rename-000004',
        kind: 'rename',
        old_path: 'alpha.md',
        path: 'Alpha.md',
        expected_sha: app.data.sha,
      });
      expect(ren.status).toBe(200);
      expect(ren.data.seq).toBe(3);
      expect((await v.call('/read?path=alpha.md')).status).toBe(404);
      const readRenamed = await v.call('/read?path=Alpha.md');
      expect(readRenamed.status).toBe(200);
      expect(readRenamed.data.content).toBe('# Alpha\nInitial content.\nAppended line.');

      // Soft delete preserves immutable R2 revision blob and allows restore
      const del = await v.call('/mutate', 'POST', {
        op_id: 'phase1-delete-000005',
        kind: 'delete',
        path: 'Alpha.md',
        expected_sha: ren.data.sha,
      });
      expect(del.status).toBe(200);
      expect(del.data.deleted).toBe(true);
      expect((await v.call('/read?path=Alpha.md')).status).toBe(404);

      // Prior immutable R2 revision MUST still exist after delete
      const r2Blob = await r2.get(r2RevisionKey(scope, ren.data.sha));
      expect(r2Blob).not.toBeNull();

      // Restore deleted note from committed history
      const rest = await v.call('/mutate', 'POST', {
        op_id: 'phase1-restore-00006',
        kind: 'restore',
        path: 'Alpha.md',
        expected_sha: null,
        revision: ren.data.sha,
      });
      expect(rest.status).toBe(200);
      expect((await v.call('/read?path=Alpha.md')).data.content).toBe('# Alpha\nInitial content.\nAppended line.');

      // Concurrent writes to DIFFERENT notes both succeed with monotonic seqs (no global CAS failure)
      const [w1, w2] = await Promise.all([
        v.call('/mutate', 'POST', { op_id: 'phase1-par-a-0000007', kind: 'write', path: 'NoteA.md', expected_sha: null, content: 'A' }),
        v.call('/mutate', 'POST', { op_id: 'phase1-par-b-0000008', kind: 'write', path: 'NoteB.md', expected_sha: null, content: 'B' }),
      ]);
      expect(w1.status).toBe(200);
      expect(w2.status).toBe(200);
      expect(w1.data.seq).not.toBe(w2.data.seq);

      // Excluded paths rejected server-side
      const excl = await v.call('/mutate', 'POST', { op_id: 'phase1-excl-00000009', kind: 'write', path: 'Private/Secret.md', expected_sha: null, content: 'secret' });
      expect(excl.status).toBe(403);
    } finally {
      await h.close();
    }
  });

  it('migrates transparently from legacy vault/manifest.json without copying existing R2 revisions', async () => {
    const h = await harness('r2');
    try {
      const legacy = new R2Vault({ ...h.bindings, EXCLUDED_PREFIXES: 'Private' } as unknown as Env);
      const created = await legacy.operate({ id: 'legacy-op-0000000001', path: 'Legacy.md', kind: 'write', expected: null, content: '# Legacy Note\nPreserved.' });
      expect(created.sha).toBeTruthy();

      const v = doClient(h.bindings, { tenantId: 'default', vaultId: 'default' });
      const read = await v.call('/read?path=Legacy.md');
      expect(read.status).toBe(200);
      expect(read.data.sha).toBe(created.sha);
      expect(read.data.content).toBe('# Legacy Note\nPreserved.');

      // Existing legacy operation ID remains idempotent after migration
      const status = await v.call('/status?operation_id=legacy-op-0000000001');
      expect(status.status).toBe(200);
      expect(status.data.sha).toBe(created.sha);

      // New edits on migrated note advance seq cleanly
      const edited = await v.call('/mutate', 'POST', {
        op_id: 'post-migrate-edit-01',
        kind: 'append',
        path: 'Legacy.md',
        expected_sha: created.sha,
        content: '\nUpdated in DO.',
      });
      expect(edited.status).toBe(200);
      expect((await v.call('/read?path=Legacy.md')).data.content).toBe('# Legacy Note\nPreserved.\nUpdated in DO.');
    } finally {
      await h.close();
    }
  });

  it('exports checksummed R2 backup snapshots and rebuilds a fresh DO cleanly while rejecting tampered backups', async () => {
    const h = await harness('r2');
    try {
      const scope: VaultScope = { tenantId: 'acme', vaultId: 'main' };
      const original = doClient(h.bindings, scope, 'vault:acme:main-original');
      const r2 = h.bindings.VAULT_R2 as R2Bucket;

      const n1 = await original.call('/mutate', 'POST', { op_id: 'backup-op-0000000001', kind: 'write', path: 'Important.md', expected_sha: null, content: 'Sensitive durable record.' });
      const n2 = await original.call('/mutate', 'POST', { op_id: 'backup-op-0000000002', kind: 'write', path: 'Temp.md', expected_sha: null, content: 'Will delete.' });
      await original.call('/mutate', 'POST', { op_id: 'backup-op-0000000003', kind: 'delete', path: 'Temp.md', expected_sha: n2.data.sha });

      const exported = await original.call('/export-snapshot', 'POST');
      expect(exported.status).toBe(200);
      expect(exported.data.head_seq).toBe(3);

      // Rebuilding into a brand-new DO instance from the R2 backup succeeds
      const rebuilt = doClient(h.bindings, scope, 'vault:acme:main-rebuilt');
      const res = await rebuilt.call('/rebuild-snapshot', 'POST', { key: exported.data.key });
      expect(res.status).toBe(200);
      expect(res.data.rebuilt).toBe(true);
      // The restored state is the snapshot's (seq 3); the head moves one past it so
      // every device cursor is expired and re-reads a snapshot.
      expect(res.data.snapshot_head_seq).toBe(3);
      expect(res.data.head_seq).toBe(4);
      expect(res.data.min_retained_seq).toBe(4);

      expect((await rebuilt.call('/read?path=Important.md')).data.content).toBe('Sensitive durable record.');
      expect((await rebuilt.call('/read?path=Temp.md')).status).toBe(404);

      // Subsequent writes on rebuilt DO strictly advance seq > 3
      const next = await rebuilt.call('/mutate', 'POST', { op_id: 'backup-op-0000000004', kind: 'append', path: 'Important.md', expected_sha: n1.data.sha, content: '\nAfter DR.' });
      expect(next.status).toBe(200);
      expect(next.data.seq).toBeGreaterThan(3);

      // Tampered snapshot checksum is rejected (fail closed)
      const rawSnap = await (await r2.get(exported.data.key))!.json<any>();
      rawSnap.payload.head_seq = 9999;
      const badKey = exported.data.key.replace('.json', '-tampered.json');
      await r2.put(badKey, JSON.stringify(rawSnap));
      const badRebuild = await rebuilt.call('/rebuild-snapshot', 'POST', { key: badKey });
      expect(badRebuild.status).toBe(503);
    } finally {
      await h.close();
    }
  });

  it('paginates deltas and snapshots, enforces cursor expiry (410) after compaction, and never deletes R2 blobs', async () => {
    const h = await harness('r2');
    try {
      const scope: VaultScope = { tenantId: 'default', vaultId: 'default' };
      const v = doClient(h.bindings, scope);
      const r2 = h.bindings.VAULT_R2 as R2Bucket;

      const shas: string[] = [];
      for (let i = 1; i <= 6; i++) {
        const r = await v.call('/mutate', 'POST', {
          op_id: `delta-op-0000000000${i}`,
          kind: 'write',
          path: `Notes/Note-${i}.md`,
          expected_sha: null,
          content: `Content ${i}`,
        });
        expect(r.status).toBe(200);
        shas.push(r.data.sha);
      }

      // Paginated delta pull (limit 2)
      const p1 = await v.call('/delta?cursor=0&limit=2');
      expect(p1.status).toBe(200);
      expect(p1.data.events).toHaveLength(2);
      expect(p1.data.has_more).toBe(true);
      expect(p1.data.next_cursor).toBe(2);

      // Acknowledge device cursor at seq 6, then compact with retain_events=2 and future clock (+40 days)
      await v.call('/ack', 'POST', {
        operation_id: 'delta-op-00000000006',
        device_id: 'device-test-00000001',
        sha: shas[5],
        status: 'applied',
        ack_seq: 6,
      });
      const futureMs = Date.now() + 40 * 86400 * 1000;
      const compacted = await v.call('/compact', 'POST', { retain_days: 30, retain_events: 2, now_ms: futureMs });
      expect(compacted.status).toBe(200);
      expect(compacted.data.compacted).toBe(4);
      expect(compacted.data.min_retained_seq).toBe(4);

      // Stale cursor=0 now receives 410 Gone (cursor_expired)
      const expired = await v.call('/delta?cursor=0&limit=10');
      expect(expired.status).toBe(410);
      expect(expired.data.code).toBe('cursor_expired');

      // Snapshot recovery returns consistent high-water mark and paginated active heads
      const snap1 = await v.call('/snapshot?after_path=&limit=4');
      expect(snap1.status).toBe(200);
      expect(snap1.data.snapshot_seq).toBe(6);
      expect(snap1.data.notes).toHaveLength(4);
      expect(snap1.data.has_more).toBe(true);

      const snap2 = await v.call(`/snapshot?after_path=${encodeURIComponent(snap1.data.next_after)}&limit=4&snapshot_seq=${snap1.data.snapshot_seq}`);
      expect(snap2.status).toBe(200);
      expect(snap2.data.notes).toHaveLength(2);
      expect(snap2.data.has_more).toBe(false);

      // Immutable R2 revision from compacted seq=1 is NEVER deleted
      expect(await r2.get(r2RevisionKey(scope, shas[0]))).not.toBeNull();
    } finally {
      await h.close();
    }
  });

  it('enforces strict tenant and vault isolation across DOs, R2 prefixes and backup snapshots', async () => {
    const h = await harness('r2');
    try {
      const scopeA: VaultScope = { tenantId: 'tenant-a', vaultId: 'vault-1' };
      const scopeB: VaultScope = { tenantId: 'tenant-b', vaultId: 'vault-1' };
      const a = doClient(h.bindings, scopeA);
      const b = doClient(h.bindings, scopeB);

      const createdA = await a.call('/mutate', 'POST', {
        op_id: 'tenant-a-secret-0001',
        kind: 'write',
        path: 'Secret.md',
        expected_sha: null,
        content: 'Tenant A confidential text.',
      });
      expect(createdA.status).toBe(200);

      // Tenant B cannot see Tenant A notes, deltas or operations
      expect((await b.call('/read?path=Secret.md')).status).toBe(404);
      expect((await b.call('/delta?cursor=0&limit=50')).data.events).toEqual([]);
      expect((await b.call('/status?operation_id=tenant-a-secret-0001')).status).toBe(404);

      // DO scope pinning rejects a mismatched tenant header routed to Tenant A's DO
      const crossHeader = await a.call('/read?path=Secret.md', 'GET', undefined, { 'X-Tenant-Id': 'tenant-b' });
      expect(crossHeader.status).toBe(403);

      // Tenant B cannot rebuild from Tenant A's R2 backup snapshot
      const snapA = await a.call('/export-snapshot', 'POST');
      expect(snapA.status).toBe(200);
      const hijack = await b.call('/rebuild-snapshot', 'POST', { key: snapA.data.key });
      expect(hijack.status).toBe(403);
    } finally {
      await h.close();
    }
  });
});
