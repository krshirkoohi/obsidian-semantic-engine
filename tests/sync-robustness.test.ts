import { describe, it, expect } from 'vitest';
import { applyMigration, harness, SYNC_TOKEN } from './helpers';
import {
  buildPushBatches,
  emptyState,
  sweepDeliveries,
  syncVaultDelta,
  TOO_LARGE_MESSAGE,
  type DeliveryPage,
  type DeliveryQuery,
  type DeltaPushOp,
  type DeltaRemoteVault,
  type LocalVault,
  type SyncState,
} from '../src/plugin/sync';
import { classifyIndexError } from '../src/worker/mirror';
import { vaultDoName } from '../src/worker/vault-do';
import { digest, HttpError, MAX_NOTE_BYTES, MAX_PUSH_BODY_BYTES, PUSH_BATCH_TARGET_BYTES } from '../src/shared';

type H = Awaited<ReturnType<typeof harness>>;

function makeLocal(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const conflicts = new Map<string, string>();
  const local: LocalVault = {
    paths: async () => [...files.keys()],
    read: async p => files.get(p) ?? null,
    replace: async (p, content, expected) => {
      if ((files.get(p) ?? null) !== expected) throw new Error('local changed');
      files.set(p, content);
    },
    trash: async (p, expected) => {
      if (files.get(p) !== expected) throw new Error('local changed');
      files.delete(p);
    },
    conflict: async (p, content) => { conflicts.set(p, content); },
  };
  return { local, files, conflicts };
}

function makeRemote(h: H, hooks: { beforePush?: (ops: DeltaPushOp[]) => Promise<void> } = {}) {
  const bodies: number[] = [];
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
      if (hooks.beforePush) await hooks.beforePush(operations);
      const body = JSON.stringify({ operations });
      bodies.push(new TextEncoder().encode(body).length);
      const res = await h.api('/api/sync/push', 'POST', { operations });
      const data = (await res.json()) as any;
      if (res.status >= 400) throw new HttpError(res.status, data?.error || 'push failed');
      return data;
    },
    read: async path => (await (await h.api('/api/note?path=' + encodeURIComponent(path))).json()) as any,
    setCursor: async (deviceId, ackSeq) => { await h.api('/api/sync/cursor', 'POST', { device_id: deviceId, ack_seq: ackSeq }); },
  };
  return { remote, bodies };
}

function doCaller(h: H) {
  const ns = h.bindings.VAULT as DurableObjectNamespace;
  const stub = ns.get(ns.idFromName(vaultDoName({ tenantId: 'default', vaultId: 'default' })));
  return async (path: string, method = 'GET', body?: unknown) => {
    const res = await stub.fetch('https://vault.internal' + path, {
      method,
      headers: { 'X-Tenant-Id': 'default', 'X-Vault-Id': 'default', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json()) as any };
  };
}

const opId = (tag: string) => `${tag}-${'0'.repeat(Math.max(0, 16 - tag.length))}x`.slice(0, 60);

describe('Finding 1: delivery receipts page by seq and are pruned', () => {
  it('pages the DO delivery queue by (seq, op_id) from a mark, migrates the schema, prunes superseded receipts and counts cursors as delivery', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const callDo = doCaller(h);
      const shas: Record<string, string> = {};
      for (const name of ['A', 'B', 'C', 'D', 'E']) {
        const r = await callDo('/mutate', 'POST', { op_id: opId('dq-' + name), kind: 'write', path: `${name}.md`, expected_sha: null, content: `# ${name}` });
        expect(r.status).toBe(200);
        shas[name] = r.data.sha;
      }
      const stats = await callDo('/stats');
      expect(stats.data.schema_version).toBe(2);

      const p1 = await callDo('/deliveries?after_seq=0&after_id=&limit=2');
      expect(p1.data.deliveries.map((d: any) => d.path)).toEqual(['A.md', 'B.md']);
      expect(p1.data.has_more).toBe(true);
      const p2 = await callDo(`/deliveries?after_seq=${p1.data.next_after_seq}&after_id=${p1.data.next_after_id}&limit=2`);
      expect(p2.data.deliveries.map((d: any) => d.path)).toEqual(['C.md', 'D.md']);
      const p3 = await callDo(`/deliveries?after_seq=${p2.data.next_after_seq}&after_id=${p2.data.next_after_id}&limit=2`);
      expect(p3.data.deliveries.map((d: any) => d.path)).toEqual(['E.md']);
      expect(p3.data.has_more).toBe(false);
      // Public route speaks the same protocol; legacy offset paging still works.
      const viaApi = (await (await h.api('/api/deliveries?after_seq=' + p2.data.next_after_seq + '&after_id=' + p2.data.next_after_id)).json()) as any;
      expect(viaApi.deliveries.map((d: any) => d.path)).toEqual(['E.md']);
      const legacy = (await (await h.api('/api/deliveries?offset=0')).json()) as any;
      expect(legacy.deliveries).toHaveLength(5);
      expect(legacy.next_offset).toBeNull();

      // Receipt for A, then supersede A: the receipt is pruned by maintenance.
      const aOp = p1.data.deliveries[0];
      expect((await callDo('/ack', 'POST', { operation_id: aOp.id, device_id: 'device-prune-00000001', sha: aOp.sha, status: 'applied' })).status).toBe(200);
      const bOp = p1.data.deliveries[1];
      expect((await callDo('/ack', 'POST', { operation_id: bOp.id, device_id: 'device-prune-00000001', sha: bOp.sha, status: 'applied' })).status).toBe(200);
      expect((await callDo('/mutate', 'POST', { op_id: opId('dq-A2'), kind: 'write', path: 'A.md', expected_sha: shas.A, content: '# A v2' })).status).toBe(200);
      const m = await callDo('/maintenance', 'POST', { force: true });
      expect(m.data.receipts_pruned).toBe(1);
      // B is still current, so its receipt survives and still reports delivery.
      expect((await callDo('/status?operation_id=' + bOp.id)).data.delivery).toBe('acknowledged');

      // A delta-sync device that never posts receipts is counted through its cursor.
      const cOp = p2.data.deliveries[0];
      expect((await callDo('/status?operation_id=' + cOp.id)).data.delivery).toBe('pending');
      await callDo('/cursor', 'POST', { device_id: 'device-delta-0000001', ack_seq: cOp.seq });
      const cStatus = (await callDo('/status?operation_id=' + cOp.id)).data;
      expect(cStatus.delivery).toBe('acknowledged');
      expect(cStatus.cursor_devices).toEqual(['device-delta-0000001']);
    } finally {
      await h.close();
    }
  });

  it('sweeps from the last-receipt mark, never passes an unresolved delivery, and falls back to OFFSET on old servers', async () => {
    const state: SyncState = emptyState();
    const local = makeLocal({ 'A.md': 'a', 'B.md': 'b', 'C.md': 'c' });
    for (const [p, c] of [['A.md', 'a'], ['B.md', 'b'], ['C.md', 'c']] as const) state.files[p] = { sha: 'sha-' + p, hash: await digest(c) };
    const queue = [
      { id: 'op-a', seq: 1, path: 'A.md', sha: 'sha-A.md', deleted: false },
      { id: 'op-b', seq: 2, path: 'B.md', sha: 'sha-B.md', deleted: false },
      { id: 'op-c', seq: 3, path: 'C.md', sha: 'sha-C.md-NEW', deleted: false }, // not applied locally yet
    ];
    const queries: DeliveryQuery[] = [];
    const seqServer = async (q: DeliveryQuery): Promise<DeliveryPage> => {
      queries.push(q);
      const after = 'after' in q ? q.after : { seq: 0, id: '' };
      const rows = queue.filter(r => r.seq > after.seq || (r.seq === after.seq && r.id > after.id)).slice(0, 2);
      const last = rows[rows.length - 1];
      const more = queue.filter(r => r.seq > (last?.seq ?? after.seq)).length > 0;
      return { deliveries: rows, next_offset: null, next_after_seq: last?.seq ?? after.seq, next_after_id: last?.id ?? after.id, has_more: more };
    };
    const acked: string[] = [];
    const ack = async (item: { id: string }) => { acked.push(item.id); };

    const r1 = await sweepDeliveries({ fetchPage: seqServer, ack, local: local.local, state, sent: {}, mark: null });
    expect(r1.seqPaging).toBe(true);
    expect(acked).toEqual(['op-a', 'op-b']);
    expect(r1.mark).toEqual({ seq: 2, id: 'op-b' }); // stops before unresolved op-c

    // Next sweep starts at the mark and only scans op-c.
    queries.length = 0;
    const r2 = await sweepDeliveries({ fetchPage: seqServer, ack, local: local.local, state, sent: r1.sent, mark: r1.mark });
    expect(queries[0]).toEqual({ after: { seq: 2, id: 'op-b' } });
    expect(r2.scanned).toBe(1);
    expect(r2.mark).toEqual({ seq: 2, id: 'op-b' });

    // Once C is applied locally the mark moves past it.
    state.files['C.md'] = { sha: 'sha-C.md-NEW', hash: await digest('c') };
    const r3 = await sweepDeliveries({ fetchPage: seqServer, ack, local: local.local, state, sent: r2.sent, mark: r2.mark });
    expect(acked).toContain('op-c');
    expect(r3.mark).toEqual({ seq: 3, id: 'op-c' });

    // Old server: ignores after_seq, answers with offset pages; whole queue is swept.
    const offsetQueries: DeliveryQuery[] = [];
    const oldServer = async (q: DeliveryQuery): Promise<DeliveryPage> => {
      offsetQueries.push(q);
      const offset = 'offset' in q ? q.offset : 0;
      const rows = queue.slice(offset, offset + 2).map(({ id, path, sha, deleted }) => ({ id, path, sha, deleted }));
      return { deliveries: rows, next_offset: offset + 2 < queue.length ? offset + 2 : null };
    };
    const r4 = await sweepDeliveries({ fetchPage: oldServer, ack, local: local.local, state, sent: {}, mark: { seq: 3, id: 'op-c' } });
    expect(r4.seqPaging).toBe(false);
    expect(r4.mark).toBeNull();
    expect(r4.scanned).toBe(3);
    expect(offsetQueries[1]).toEqual({ offset: 2 });
  });
});

describe('Finding 2: pushing does not skip other devices\' concurrent edits', () => {
  it('pulls device B\'s edit committed while device A was pushing', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const plain = makeRemote(h).remote;
      const a = makeLocal({ 'x.md': 'x v1' });
      const aState = emptyState();
      await syncVaultDelta(a.local, plain, aState, async () => {}, 'device-a-00000000001');
      const b = makeLocal();
      const bState = emptyState();
      await syncVaultDelta(b.local, plain, bState, async () => {}, 'device-b-00000000002');
      expect(b.files.get('x.md')).toBe('x v1');

      // A edits y.md. Between A's pull and A's push, B edits x.md and pushes.
      let raced = false;
      const racing = makeRemote(h, {
        beforePush: async () => {
          if (raced) return;
          raced = true;
          b.files.set('x.md', 'x v2');
          bState.dirty = ['x.md'];
          const rb = await syncVaultDelta(b.local, plain, bState, async () => {}, 'device-b-00000000002');
          expect(rb.pushed).toBe(1);
        },
      }).remote;
      a.files.set('y.md', 'y from A');
      aState.dirty = ['y.md'];
      const ra = await syncVaultDelta(a.local, racing, aState, async () => {}, 'device-a-00000000001');
      expect(ra.pushed).toBe(1);
      expect(raced).toBe(true);

      // Next routine sync on A must pull x v2 (previously A stayed on "x v1").
      const ra2 = await syncVaultDelta(a.local, plain, aState, async () => {}, 'device-a-00000000001');
      expect(a.files.get('x.md')).toBe('x v2');
      expect(ra2.pulled).toBe(1);
      expect(ra2.conflicts).toEqual([]);
      // A's own write replays as a no-op.
      expect(a.files.get('y.md')).toBe('y from A');
      expect(a.conflicts.size).toBe(0);
    } finally {
      await h.close();
    }
  });
});

describe('Finding 3: push batches are sized by bytes and 413 is a per-note error', () => {
  it('groups operations by serialized size and sends an oversized one alone', () => {
    const op = (path: string, size: number): { op: DeltaPushOp } => ({ op: { op_id: opId('b-' + path), kind: 'write', path, expected_sha: null, content: 'x'.repeat(size) } });
    const batches = buildPushBatches([op('a.md', 200_000), op('b.md', 200_000), op('c.md', 200_000), op('big.md', 500_000), op('d.md', 10), op('e.md', 10)], 20, PUSH_BATCH_TARGET_BYTES);
    expect(batches.map(b => b.map(x => x.op.path))).toEqual([['a.md', 'b.md'], ['c.md'], ['big.md'], ['d.md', 'e.md']]);
    for (const b of batches) {
      const bytes = new TextEncoder().encode(JSON.stringify({ operations: b.map(x => x.op) })).length;
      if (b.length > 1) expect(bytes).toBeLessThanOrEqual(PUSH_BATCH_TARGET_BYTES);
    }
    const many = buildPushBatches(Array.from({ length: 45 }, (_, i) => op(`n${i}.md`, 5)), 20, PUSH_BATCH_TARGET_BYTES);
    expect(many.map(b => b.length)).toEqual([20, 20, 5]);
  });

  it('uploads 3x200 KB notes without a 413 and accepts a worst-case-escaped note sent alone', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const config = (await (await h.api('/api/config')).json()) as any;
      expect(config.sync_limits.max_push_bytes).toBe(PUSH_BATCH_TARGET_BYTES);
      const { remote, bodies } = makeRemote(h);
      const notes: Record<string, string> = {};
      for (const n of ['One', 'Two', 'Three']) notes[`Big/${n}.md`] = `# ${n}\n` + 'lorem ipsum '.repeat(17_000);
      const dev = makeLocal(notes);
      const res = await syncVaultDelta(dev.local, remote, emptyState(), async () => {}, 'device-big-000000001');
      expect(res.pushed).toBe(3);
      expect(res.transient).toEqual([]);
      expect(res.tooLarge).toEqual([]);
      expect(bodies.length).toBe(2);
      for (const b of bodies) expect(b).toBeLessThanOrEqual(PUSH_BATCH_TARGET_BYTES);

      // ~100K control characters serialize to ~600 KB of JSON: above the old 532 KB cap,
      // within MAX_PUSH_BODY_BYTES, so one legitimate note is never rejected as 413.
      const escaped = '\u0001'.repeat(100_000);
      const body = JSON.stringify({ operations: [{ op_id: opId('esc'), kind: 'write', path: 'Escaped.md', expected_sha: null, content: escaped }] });
      expect(body.length).toBeGreaterThan(MAX_NOTE_BYTES * 2 + 8192);
      expect(body.length).toBeLessThan(MAX_PUSH_BODY_BYTES);
      const pushed = await h.api('/api/sync/push', 'POST', JSON.parse(body));
      expect(pushed.status).toBe(200);
      // Above the cap is still refused.
      const tooBig = await h.call('/api/sync/push', { method: 'POST', headers: { Authorization: `Bearer ${SYNC_TOKEN}`, 'Content-Type': 'application/json' }, body: 'x'.repeat(MAX_PUSH_BODY_BYTES + 1) });
      expect(tooBig.status).toBe(413);
    } finally {
      await h.close();
    }
  });

  it('treats 413 as a per-note error, splits multi-note batches, and preflights oversized notes', async () => {
    const pushes: string[][] = [];
    const remote: DeltaRemoteVault = {
      delta: async cursor => ({ expired: false, events: [], next_cursor: cursor, has_more: false, head_seq: cursor }),
      snapshot: async () => ({ snapshot_seq: 0, notes: [], next_after: null, has_more: false }),
      push: async ops => {
        pushes.push(ops.map(o => o.path));
        if (ops.some(o => o.path === 'Huge.md')) throw new HttpError(413, 'Request is too large.');
        return { head_seq: 1, results: ops.map((o, i) => ({ op_id: o.op_id, ok: true, status: 200, seq: i + 1, sha: 'a'.repeat(64) })) };
      },
      read: async () => { throw new Error('unused'); },
      setCursor: async () => {},
    };
    const dev = makeLocal({ 'Small.md': 'small', 'Huge.md': 'huge but server says no', 'Giant.md': 'g'.repeat(MAX_NOTE_BYTES + 1) });
    const state = emptyState();
    state.cursor = 0;
    const res = await syncVaultDelta(dev.local, remote, state, async () => {}, 'device-413-000000001');
    expect(res.pushed).toBe(1);
    expect(res.transient).toEqual([]);
    expect(res.serverBusy).toBe(false);
    expect([...res.tooLarge].sort()).toEqual(['Giant.md', 'Huge.md']);
    expect(state.conflicts['Huge.md']).toBe(TOO_LARGE_MESSAGE);
    expect(state.conflicts['Giant.md']).toBe(TOO_LARGE_MESSAGE);
    // Giant.md never reached the network; the 413 batch was split and only Huge.md retried alone.
    expect(pushes.flat()).not.toContain('Giant.md');
    expect(pushes.at(-1)).toEqual(['Huge.md']);
    // Still queued locally so it syncs once it shrinks.
    expect(state.dirty).toContain('Huge.md');

    // A 503 is transient and flagged as server-busy (not "waiting for connection").
    const busy: DeltaRemoteVault = { ...remote, push: async () => { throw new HttpError(503, 'busy'); } };
    const dev2 = makeLocal({ 'Later.md': 'later' });
    const s2 = emptyState(); s2.cursor = 0;
    const r2 = await syncVaultDelta(dev2.local, busy, s2, async () => {}, 'device-503-000000001');
    expect(r2.transient).toEqual(['Later.md']);
    expect(r2.serverBusy).toBe(true);
  });
});

describe('Finding 4: platform errors never dead-letter notes', () => {
  it('classifies quota, rate-limit/5xx and permanent errors', () => {
    expect(classifyIndexError(new Error('4006: you have used up your daily free allocation of 10,000 neurons'))).toBe('quota');
    expect(classifyIndexError(new Error('D1_ERROR: Exceeded daily row write limit (7500)'))).toBe('quota');
    expect(classifyIndexError(new HttpError(429, 'Slow down'))).toBe('transient');
    expect(classifyIndexError(new Error('upstream returned 503 Service Unavailable'))).toBe('transient');
    expect(classifyIndexError(new Error('Note is too large.'))).toBe('permanent');
    expect(classifyIndexError(new HttpError(503, 'Missing R2 revision. Restore from backup.'))).toBe('permanent');
    expect(classifyIndexError(new Error('YAMLException: bad indentation'))).toBe('permanent');
  });

  it('defers on quota until the UTC reset without spending attempts, retries dead letters via the API, and reports the count', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    const ai = h.bindings.AI as any;
    try {
      const callDo = doCaller(h);
      await ai.setFailure('4006: you have used up your daily free allocation of 10,000 neurons');
      const p = (await (await h.api('/api/sync/push', 'POST', { operations: [{ op_id: opId('quota'), kind: 'write', path: 'Quota.md', expected_sha: null, content: '# Quota\nAmber.' }] })).json()) as any;
      expect(p.results[0].ok).toBe(true);
      for (let i = 0; i < 7; i++) await h.sync();
      const stats = (await callDo('/stats')).data;
      expect(stats.dead_letter_count).toBe(0);
      expect(stats.outbox_pending).toBe(1);
      const now = new Date();
      expect(stats.outbox_deferred).toBe(1);
      const reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      expect(stats.next_retry_at).toBeGreaterThanOrEqual(reset);
      expect(stats.next_retry_at).toBeLessThanOrEqual(reset + 5 * 60_000);
      const status = (await (await h.api('/api/status')).json()) as any;
      expect(status.sync?.quota_deferred).toBe(true);
      expect(status.dead_letter_count).toBe(0);

      // Rate limits/5xx: a short deferral, no attempts spent either.
      await ai.setFailure('upstream returned 503 Service Unavailable');
      expect((await h.api('/api/index/retry', 'POST', {})).status).toBe(202); // releases the quota deferral
      for (let i = 0; i < 7; i++) {
        const r = await h.sync();
        expect(r.processed ?? 0).toBe(0);
      }
      const s2 = (await callDo('/stats')).data;
      expect(s2.dead_letter_count).toBe(0);
      expect(s2.outbox_deferred).toBe(1);
      expect(s2.next_retry_at - Date.now()).toBeLessThanOrEqual(15 * 60_000);

      // A genuinely failing note does dead-letter, shows in status and can be retried.
      for (let i = 1; i <= 5; i++) await callDo('/outbox/fail', 'POST', { seq: p.results[0].seq, error: 'Invalid YAML' });
      const s3 = (await (await h.api('/api/status')).json()) as any;
      expect(s3.dead_letter_count).toBe(1);
      expect((await h.call('/api/index/retry', { method: 'POST' })).status).toBe(401);
      await ai.setFailure(false);
      const retried = (await (await h.api('/api/index/retry', 'POST', {})).json()) as any;
      expect(retried.retried).toBe(1);
      let done: any;
      for (let i = 0; i < 3 && !done?.complete; i++) done = await h.sync();
      expect((await callDo('/stats')).data.dead_letter_count).toBe(0);
      const row = await h.db.prepare('SELECT path FROM notes WHERE path=? AND active=1').bind('Quota.md').first<any>();
      expect(row?.path).toBe('Quota.md');
      const s4 = (await (await h.api('/api/status')).json()) as any;
      expect(s4.dead_letter_count).toBe(0);
      expect(s4.sync?.quota_deferred).toBe(false);
    } finally {
      await ai.setFailure(false);
      await h.close();
    }
  });
});

describe('Finding 5: indexed link lookup and running counts', () => {
  const push = async (h: H, operations: unknown[]) => {
    const r = (await (await h.api('/api/sync/push', 'POST', { operations })).json()) as any;
    expect(r.results.every((x: any) => x.ok)).toBe(true);
    return r.results as any[];
  };
  const countsMatch = async (h: H) => {
    const state = await h.db.prepare("SELECT key,value FROM state WHERE key IN ('count:notes_active','count:chunks')").all<any>();
    const m = Object.fromEntries(state.results.map((r: any) => [r.key, Number(r.value)]));
    const notes = (await h.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE active=1').first<any>()).n;
    const chunks = (await h.db.prepare('SELECT COUNT(*) AS n FROM chunks').first<any>()).n;
    expect(m['count:notes_active']).toBe(notes);
    expect(m['count:chunks']).toBe(chunks);
    const status = (await (await h.api('/api/status')).json()) as any;
    expect(status.vector_capacity.stored_vectors).toBe(chunks);
    expect(status['count:chunks']).toBeUndefined();
    return { notes, chunks };
  };

  it('resolves basename and alias links through indexes and keeps running counts exact across edits, renames and deletes', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const r1 = await push(h, [
        { op_id: opId('l-target'), kind: 'write', path: 'Topics/Deep/Physics.md', expected_sha: null, content: '---\naliases: [Phys]\n---\n# Physics\nQuantum.' },
        { op_id: opId('l-dup1'), kind: 'write', path: 'A/Readme.md', expected_sha: null, content: '# A readme' },
        { op_id: opId('l-dup2'), kind: 'write', path: 'B/Readme.md', expected_sha: null, content: '# B readme' },
        { op_id: opId('l-source'), kind: 'write', path: 'Journal/Today.md', expected_sha: null, content: '# Today\n[[Physics]] and [[Phys]] and [[Readme]].\n\n## Later\nMore text here.' },
      ]);
      let rep: any;
      for (let i = 0; i < 3 && !rep?.complete; i++) rep = await h.sync();
      const links = await h.db.prepare('SELECT target FROM links WHERE source=? ORDER BY target').bind('Journal/Today.md').all<any>();
      // Ambiguous "Readme" is omitted; basename and alias both resolve to Physics.
      expect(links.results.map((r: any) => r.target)).toEqual(['Topics/Deep/Physics.md']);
      const aliasRows = await h.db.prepare('SELECT alias,path FROM note_aliases').all<any>();
      expect(aliasRows.results).toEqual([{ alias: 'Phys', path: 'Topics/Deep/Physics.md' }]);
      const plan = await h.db.prepare("EXPLAIN QUERY PLAN SELECT path, aliases FROM notes WHERE active=1 AND basename IN ('Physics')").all<any>();
      expect(JSON.stringify(plan.results)).toContain('notes_basename_idx');
      const c1 = await countsMatch(h);
      expect(c1.notes).toBe(4);

      // Rename the target, edit the source, delete a duplicate.
      await push(h, [
        { op_id: opId('l-rename'), kind: 'rename', old_path: 'Topics/Deep/Physics.md', path: 'Topics/Mechanics.md', expected_sha: r1[0].sha },
        { op_id: opId('l-delete'), kind: 'delete', path: 'B/Readme.md', expected_sha: r1[2].sha },
        { op_id: opId('l-edit'), kind: 'write', path: 'Journal/Today.md', expected_sha: r1[3].sha, content: '# Today\n[[Phys]] then [[Readme]].' },
      ]);
      rep = undefined;
      for (let i = 0; i < 3 && !rep?.complete; i++) rep = await h.sync();
      const links2 = await h.db.prepare('SELECT target FROM links WHERE source=? ORDER BY target').bind('Journal/Today.md').all<any>();
      expect(links2.results.map((r: any) => r.target)).toEqual(['A/Readme.md', 'Topics/Mechanics.md']);
      const c2 = await countsMatch(h);
      expect(c2.notes).toBe(3);
      const idle = await h.sync();
      expect(idle.idle).toBe(true);
      expect(idle.indexed_notes).toBe(3);
    } finally {
      await h.close();
    }
  });

  it('keeps resolving links before migration 0003 is applied and backfills existing rows when it is', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' }, { migrations: 2 });
    try {
      await push(h, [
        { op_id: opId('m-target'), kind: 'write', path: 'People/Ada Lovelace.md', expected_sha: null, content: '---\naliases: [Ada]\n---\n# Ada' },
        { op_id: opId('m-source'), kind: 'write', path: 'Days/Mon.md', expected_sha: null, content: '# Mon\nMet [[Ada]] today.' },
      ]);
      let rep: any;
      for (let i = 0; i < 3 && !rep?.complete; i++) rep = await h.sync();
      const links = await h.db.prepare('SELECT target FROM links WHERE source=?').bind('Days/Mon.md').all<any>();
      expect(links.results.map((r: any) => r.target)).toEqual(['People/Ada Lovelace.md']);

      await applyMigration(h.db, 'migrations/0003_link_lookup_index.sql');
      const backfilled = await h.db.prepare('SELECT alias,path FROM note_aliases').all<any>();
      expect(backfilled.results).toEqual([{ alias: 'Ada', path: 'People/Ada Lovelace.md' }]);
      const base = await h.db.prepare('SELECT basename FROM notes WHERE path=?').bind('People/Ada Lovelace.md').first<any>();
      expect(base.basename).toBe('Ada Lovelace');
      await countsMatch(h);
    } finally {
      await h.close();
    }
  });
});
