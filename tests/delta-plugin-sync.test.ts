import { describe, it, expect } from 'vitest';
import { harness } from './helpers';
import { emptyState, syncVaultDelta, type DeltaRemoteVault, type LocalVault, type SyncState } from '../src/plugin/sync';
import { vaultDoName } from '../src/worker/vault-do';

function makeLocal(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const conflicts = new Map<string, string>();
  let readCalls = 0;
  const local: LocalVault = {
    paths: async () => [...files.keys()],
    read: async p => {
      readCalls++;
      return files.get(p) ?? null;
    },
    replace: async (p, content, expected) => {
      if ((files.get(p) ?? null) !== expected) throw new Error('local changed');
      files.set(p, content);
    },
    trash: async (p, expected) => {
      if (files.get(p) !== expected) throw new Error('local changed');
      files.delete(p);
    },
    conflict: async (p, content) => {
      conflicts.set(p, content);
    },
  };
  return { local, files, conflicts, resetReads: () => { readCalls = 0; }, getReads: () => readCalls };
}

function makeDeltaRemote(h: Awaited<ReturnType<typeof harness>>) {
  let pushCalls = 0;
  let maxBatchSeen = 0;
  const remote: DeltaRemoteVault = {
    delta: async (cursor, limit) => {
      const res = await h.api(`/api/sync/delta?cursor=${cursor}&limit=${limit}`);
      const data = (await res.json()) as any;
      if (res.status === 410) return { expired: true, code: 'cursor_expired', min_cursor: data.min_cursor, head_seq: data.head_seq };
      return data;
    },
    snapshot: async (afterPath, limit, snapshotSeq) => {
      const q = new URLSearchParams({ after_path: afterPath, limit: String(limit) });
      if (snapshotSeq !== undefined) q.set('snapshot_seq', String(snapshotSeq));
      return (await (await h.api('/api/sync/snapshot?' + q.toString())).json()) as any;
    },
    push: async operations => {
      pushCalls++;
      maxBatchSeen = Math.max(maxBatchSeen, operations.length);
      const res = await h.api('/api/sync/push', 'POST', { operations });
      expect(res.status).toBe(200);
      return (await res.json()) as any;
    },
    read: async path => {
      const res = await h.api('/api/note?path=' + encodeURIComponent(path));
      expect(res.status).toBe(200);
      return (await res.json()) as any;
    },
    setCursor: async (deviceId, ackSeq) => {
      const res = await h.api('/api/sync/cursor', 'POST', { device_id: deviceId, ack_seq: ackSeq });
      expect(res.status).toBe(200);
    },
  };
  return { remote, getPushStats: () => ({ pushCalls, maxBatchSeen }) };
}

describe('Phase 4: Plugin cursor-based delta sync (syncVaultDelta)', () => {
  it('syncs 25 new notes in Free-Tier batches (<=20), performs O(delta) routine syncs, and preserves offline conflicts between Mac and iPhone', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const { remote, getPushStats } = makeDeltaRemote(h);

      // Mac starts with 25 notes -> must automatically split into 2 push batches (20 + 5)
      const initial: Record<string, string> = {};
      for (let i = 1; i <= 25; i++) initial[`Notes/N-${String(i).padStart(2, '0')}.md`] = `# Note ${i}`;
      const mac = makeLocal(initial);
      const macState: SyncState = emptyState();
      const macId = 'device-mac-000000001';

      const r1 = await syncVaultDelta(mac.local, remote, macState, async () => {}, macId);
      expect(r1.pushed).toBe(25);
      expect(r1.conflicts).toEqual([]);
      expect(getPushStats().pushCalls).toBe(2);
      expect(getPushStats().maxBatchSeen).toBeLessThanOrEqual(20);

      // Routine no-op sync on Mac reads ZERO local files (no full-vault scan!)
      mac.resetReads();
      const rNoop = await syncVaultDelta(mac.local, remote, macState, async () => {}, macId);
      expect(rNoop.pulled).toBe(0);
      expect(rNoop.pushed).toBe(0);
      expect(mac.getReads()).toBe(0);

      // iPhone joins and pulls all 25 notes via snapshot recovery
      const iphone = makeLocal();
      const iphoneState: SyncState = emptyState();
      const iphoneId = 'device-ios-000000002';
      const rJoin = await syncVaultDelta(iphone.local, remote, iphoneState, async () => {}, iphoneId);
      expect(rJoin.pulled).toBe(25);
      expect(iphone.files.size).toBe(25);

      // Offline conflict: Mac edits Note 1 and pushes; iPhone edits Note 1 offline and syncs later
      mac.files.set('Notes/N-01.md', '# Note 1 (Mac edit)');
      macState.dirty = ['Notes/N-01.md'];
      const rMacEdit = await syncVaultDelta(mac.local, remote, macState, async () => {}, macId);
      expect(rMacEdit.pushed).toBe(1);

      iphone.files.set('Notes/N-01.md', '# Note 1 (iPhone offline edit)');
      iphoneState.dirty = ['Notes/N-01.md'];
      const rIosSync = await syncVaultDelta(iphone.local, remote, iphoneState, async () => {}, iphoneId);
      expect(rIosSync.conflicts).toContain('Notes/N-01.md');
      // iPhone local edit is preserved untouched, cloud copy saved to conflict folder
      expect(iphone.files.get('Notes/N-01.md')).toBe('# Note 1 (iPhone offline edit)');
      expect(iphone.conflicts.get('Notes/N-01.md')).toBe('# Note 1 (Mac edit)');
    } finally {
      await h.close();
    }
  });

  it('recovers cleanly from 410 cursor_expired via snapshot + delta catch-up without losing notes', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const { remote } = makeDeltaRemote(h);
      const mac = makeLocal({ 'A.md': 'Alpha', 'B.md': 'Bravo', 'C.md': 'Charlie' });
      const macState: SyncState = emptyState();
      await syncVaultDelta(mac.local, remote, macState, async () => {}, 'device-mac-000000001');

      // iPhone has a stale cursor=0 while journal is compacted past seq 2
      const ns = h.bindings.VAULT as DurableObjectNamespace;
      const stub = ns.get(ns.idFromName(vaultDoName({ tenantId: 'default', vaultId: 'default' })));
      await stub.fetch('https://vault.internal/compact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': 'default', 'X-Vault-Id': 'default' },
        body: JSON.stringify({ retain_days: 30, retain_events: 1, now_ms: Date.now() + 40 * 86400 * 1000 }),
      });

      const iphone = makeLocal();
      const iphoneState: SyncState = { ...emptyState(), cursor: 0 };
      const res = await syncVaultDelta(iphone.local, remote, iphoneState, async () => {}, 'device-ios-000000002');
      expect(res.pulled).toBe(3);
      expect(iphone.files.get('A.md')).toBe('Alpha');
      expect(iphone.files.get('B.md')).toBe('Bravo');
      expect(iphone.files.get('C.md')).toBe('Charlie');
      expect(iphoneState.cursor).toBeGreaterThanOrEqual(3);
    } finally {
      await h.close();
    }
  });
});
