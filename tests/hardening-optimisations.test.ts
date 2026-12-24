import { describe, it, expect } from 'vitest';
import { harness } from './helpers';
import { emptyState, syncVaultDelta, type DeltaRemoteVault, type LocalVault, type SyncState } from '../src/plugin/sync';
import { vaultDoName } from '../src/worker/vault-do';

describe('Hardening optimisations: daily backups, dead-letter cap, mtime fast-path and backpressure', () => {
  it('runs daily backup maintenance only when changes exist and 24h have elapsed, and caps poison-note outbox retries at 5', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const ns = h.bindings.VAULT as DurableObjectNamespace;
      const stub = ns.get(ns.idFromName(vaultDoName({ tenantId: 'default', vaultId: 'default' })));
      const callDo = async (path: string, method = 'GET', body?: unknown) => {
        const res = await stub.fetch('https://vault.internal' + path, {
          method,
          headers: { 'X-Tenant-Id': 'default', 'X-Vault-Id': 'default', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, data: (await res.json()) as any };
      };

      // Create a note -> seq 1
      const c1 = await callDo('/mutate', 'POST', {
        op_id: 'hardening-op-0000001',
        kind: 'write',
        path: 'Poison.md',
        expected_sha: null,
        content: '---\nbroken: [\n---\nBad YAML',
      });
      expect(c1.status).toBe(200);

      // Fail outbox 5 times -> hits dead-letter cap and stops returning in normal /outbox
      for (let i = 1; i <= 5; i++) {
        const f = await callDo('/outbox/fail', 'POST', { seq: 1, error: 'Invalid YAML' });
        expect(f.data.attempts).toBe(i);
        expect(f.data.dead_lettered).toBe(i === 5);
      }
      const statsDead = await callDo('/stats');
      expect(statsDead.data.outbox_pending).toBe(0);
      expect(statsDead.data.dead_letter_count).toBe(1);

      // Editing the note clears the dead-letter entry and enqueues a fresh seq
      const c2 = await callDo('/mutate', 'POST', {
        op_id: 'hardening-op-0000002',
        kind: 'write',
        path: 'Poison.md',
        expected_sha: c1.data.sha,
        content: '# Fixed Note\nValid Markdown.',
      });
      expect(c2.status).toBe(200);
      const statsFixed = await callDo('/stats');
      expect(statsFixed.data.dead_letter_count).toBe(0);
      expect(statsFixed.data.outbox_pending).toBe(1);

      // Daily maintenance: first call backs up to R2; immediate second call is a no-op; +25h with new edit backs up again
      const t0 = Date.UTC(2026, 11, 24, 12, 0, 0);
      const m1 = await callDo('/maintenance', 'POST', { now_ms: t0 });
      expect(m1.data.ran_backup).toBe(true);
      expect(m1.data.backup.head_seq).toBe(2);

      const m2 = await callDo('/maintenance', 'POST', { now_ms: t0 + 3600_000 });
      expect(m2.data.ran_backup).toBe(false);

      await callDo('/mutate', 'POST', {
        op_id: 'hardening-op-0000003',
        kind: 'write',
        path: 'Day2.md',
        expected_sha: null,
        content: 'Day 2 note.',
      });
      const m3 = await callDo('/maintenance', 'POST', { now_ms: t0 + 25 * 3600_000 });
      expect(m3.data.ran_backup).toBe(true);
      expect(m3.data.backup.head_seq).toBe(3);
    } finally {
      await h.close();
    }
  });

  it('skips disk reads on unchanged files via mtime/size stat fast-path and backs off cleanly on 429 push errors', async () => {
    const files = new Map<string, { content: string; mtime: number }>([
      ['One.md', { content: 'Alpha', mtime: 1000 }],
      ['Two.md', { content: 'Bravo', mtime: 1000 }],
    ]);
    let diskReads = 0;
    const local: LocalVault = {
      paths: async () => [...files.keys()],
      read: async p => {
        diskReads++;
        return files.get(p)?.content ?? null;
      },
      stat: async p => {
        const entry = files.get(p);
        return entry ? { mtime: entry.mtime, size: entry.content.length } : null;
      },
      replace: async (p, content) => { files.set(p, { content, mtime: 2000 }); },
      trash: async p => { files.delete(p); },
      conflict: async () => {},
    };

    let pushAttempts = 0;
    let failPushWith429 = false;
    let seq = 0;
    const remote: DeltaRemoteVault = {
      delta: async cursor => ({ expired: false, events: [], next_cursor: cursor, has_more: false, head_seq: seq }),
      snapshot: async () => ({ snapshot_seq: seq, notes: [], next_after: null, has_more: false }),
      push: async ops => {
        pushAttempts++;
        if (failPushWith429) throw new Error('HTTP 429 Too Many Requests');
        return {
          head_seq: seq + ops.length,
          results: ops.map(op => {
            seq++;
            return { op_id: op.op_id, ok: true, status: 200, seq, path: op.path, sha: String(seq).padStart(64, 'a') };
          }),
        };
      },
      read: async path => ({ path, sha: 'a'.repeat(64), content: '' }),
      setCursor: async () => {},
    };

    const state: SyncState = emptyState();
    const r1 = await syncVaultDelta(local, remote, state, async () => {}, 'device-stat-00000001');
    expect(r1.pushed).toBe(2);
    expect(state.files['One.md'].mtime).toBe(1000);

    // Forced full reconciliation with unchanged mtime/size performs ZERO disk reads!
    diskReads = 0;
    const r2 = await syncVaultDelta(local, remote, state, async () => {}, 'device-stat-00000001', [], { forceReconcile: true });
    expect(r2.pushed).toBe(0);
    expect(diskReads).toBe(0);

    // External edit bumps mtime -> detected immediately with only 1 file read
    files.set('One.md', { content: 'Alpha edited externally', mtime: 2000 });
    diskReads = 0;
    const r3 = await syncVaultDelta(local, remote, state, async () => {}, 'device-stat-00000001', [], { forceReconcile: true });
    expect(r3.pushed).toBe(1);
    expect(diskReads).toBe(2); // 1 during reconcile check + 1 during push

    // Backpressure: add 25 dirty notes, simulate 429 on batch 1 -> stops immediately after 1 attempt and preserves dirty queue
    for (let i = 1; i <= 25; i++) {
      files.set(`Burst/N-${i}.md`, { content: `Burst ${i}`, mtime: 3000 });
      state.dirty!.push(`Burst/N-${i}.md`);
    }
    pushAttempts = 0;
    failPushWith429 = true;
    const r4 = await syncVaultDelta(local, remote, state, async () => {}, 'device-stat-00000001', [], { maxPushBatch: 20 });
    expect(pushAttempts).toBe(1); // Did NOT hammer batch 2 after 429!
    expect(r4.transient).toHaveLength(25);
    expect(state.dirty!.length).toBe(25);
  });
});
