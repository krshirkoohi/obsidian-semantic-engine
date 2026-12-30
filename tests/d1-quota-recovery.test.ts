// Regression contract for the 24 Dec D1 row-write outage. Synthetic data only.
// No real Cloudflare credentials, vaults, or network requests.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ORIGIN, SYNC_TOKEN, PASSWORD } from './helpers';
import { vaultDoName } from '../src/worker/vault-do';

const BEFORE = Date.UTC(2026, 11, 23, 23, 59);
const ALERT = Date.UTC(2026, 11, 24, 0, 17, 29);
const RESET = Date.UTC(2026, 11, 25);
const AFTER = RESET + 180_000;
type Fault = 'none' | 'all' | 'links' | 'state' | 'reads';
let buildDir: string;
beforeAll(async () => {
  await mkdir('dist', { recursive: true });
  buildDir = await mkdtemp(resolve('dist', 'ose-d1-quota-bundle-'));
  await build({ entryPoints: ['tests/fixtures/d1-quota-worker.ts'], outfile: join(buildDir, 'worker.mjs'),
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
    external: ['cloudflare:workers', 'node:*'], conditions: ['workerd', 'worker', 'browser'] });
});
afterAll(async () => { if (buildDir) await rm(buildDir, { recursive: true, force: true }); });

async function scenario() {
  const dir = await mkdtemp(resolve('dist', 'ose-d1-quota-state-'));
  let mf: Miniflare;
  let db: D1Database;
  let bindings: any;
  async function start(fault: Fault, now: number, init = false) {
    mf = new Miniflare(convertV4MiniflareOptions({
      resourcePersistencePath: dir,
      workers: [{
        name: 'engine', modules: true, scriptPath: join(buildDir, 'worker.mjs'),
        compatibilityDate: '2026-10-01', compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
        bindings: { STORAGE_BACKEND: 'r2', VAULT_ENGINE: 'do', PUBLIC_URL: ORIGIN,
          SYNC_TOKEN, OWNER_PASSWORD: PASSWORD, VAULT_NAME: 'Synthetic quota vault',
          ENABLE_CHATGPT_WRITES: 'true', TEST_D1_FAULT: fault, TEST_NOW_MS: String(now) },
        r2Buckets: { VAULT_R2: 'quota-vault' }, d1Databases: { DB: 'quota-db' },
        kvNamespaces: { OAUTH_KV: 'quota-oauth' },
        durableObjects: { MIRROR: { className: 'MirrorCoordinator', useSQLite: true },
          VAULT: { className: 'VaultCoordinator', useSQLite: true } },
        serviceBindings: { AI: { name: 'services', entrypoint: 'FakeAI' },
          VECTORIZE: { name: 'services', entrypoint: 'FakeVectors' } },
        outboundService: async () => new Response('Unexpected test egress', { status: 500 }),
      }, { name: 'services', modules: true, scriptPath: 'tests/fixtures/services.mjs', compatibilityDate: '2026-10-01' }],
    }));
    db = await mf.getD1Database('DB') as unknown as D1Database;
    if (init) {
      const schema = await readFile('migrations/0001_initial.sql', 'utf8');
      const delta = await readFile('migrations/0002_delta_sync.sql', 'utf8');
      await db.exec(schema.replace(/CREATE TRIGGER[\s\S]*?END;/g, s => s.replace(/\n/g, ' '))
        .replace(/CREATE TABLE[\s\S]*?\);/g, s => s.replace(/\n/g, ' ')));
      await db.exec(delta.split('\n').filter(l => l.trim() && !l.trim().startsWith('--')).join('\n'));
    }
    bindings = await mf.getBindings();
  }
  const api = async (path: string, method = 'GET', body?: unknown) => {
    const response = await mf.dispatchFetch(ORIGIN + path, {
      method, headers: { Authorization: 'Bearer ' + SYNC_TOKEN, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() as any };
  };
  const doCall = async (path: string, body?: unknown) => {
    const stub = bindings.VAULT.get(bindings.VAULT.idFromName(vaultDoName({ tenantId: 'default', vaultId: 'default' })));
    const response = await stub.fetch('https://vault.internal' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Tenant-Id': 'default', 'X-Vault-Id': 'default', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return await response.json() as any;
  };
  const sync = async () => {
    const response = await bindings.MIRROR.get(bindings.MIRROR.idFromName('vault')).fetch('https://mirror.internal/sync');
    return { status: response.status, data: await response.json() as any };
  };
  const mutation = (i: number, path: string, content: string, expected_sha: string | null = null) =>
    ({ op_id: 'd1-quota-regression-' + String(i).padStart(4, '0'), kind: 'write', path, content, expected_sha });
  const write = (i: number, path: string, content: string, expected_sha: string | null = null) =>
    doCall('/mutate', mutation(i, path, content, expected_sha));
  const search = (query: string) => api('/api/search', 'POST', { query, mode: 'keyword', limit: 10 });
  const restart = async (fault: Fault, now: number) => { await mf.dispose(); await start(fault, now); };
  const close = async () => { try { if (mf) await mf.dispose(); } finally { await rm(dir, { recursive: true, force: true }); } };
  try { await start('none', BEFORE, true); } catch (e) { await close(); throw e; }
  return { api, doCall, sync, mutation, write, search, restart, close, get db() { return db; }, get bindings() { return bindings; } };
}

describe('24 Dec 2026 D1 write-quota recovery contract', () => {
  it('acknowledges durable cloud writes independently of indexing and replays the same operation after restart', async () => {
    const h = await scenario();
    try {
      await h.restart('all', ALERT);
      const op = h.mutation(1, 'Quota.md', '# Quota\nsynthetic cobalt lantern');
      const pushed = await h.api('/api/sync/push', 'POST', { operations: [op] });
      expect(pushed.status).toBe(200);
      const result = pushed.data.results[0];
      expect(result).toMatchObject({ ok: true, status: 200, path: op.path });
      expect((await h.api('/api/note?path=Quota.md')).data).toMatchObject({ sha: result.sha, content: op.content });
      expect(await h.doCall('/status?operation_id=' + op.op_id)).toMatchObject({ cloud_committed: true, delivery: 'pending' });
      expect((await h.doCall('/stats')).outbox_pending).toBe(1);
      await h.sync(); // drain the queued background mirror attempt
      await h.restart('all', ALERT + 900_000);
      const replay = await h.api('/api/sync/push', 'POST', { operations: [op] });
      expect(replay.data.results[0]).toMatchObject({ ok: true, replayed: true, sha: result.sha, seq: result.seq });
      const receipt = await h.api('/api/ack', 'POST', { operation_id: op.op_id,
        device_id: 'synthetic-device-001', sha: result.sha, status: 'applied' });
      expect(receipt).toMatchObject({ status: 200, data: { acknowledged: true } });
      expect(await h.doCall('/status?operation_id=' + op.op_id)).toMatchObject({ delivery: 'acknowledged', current: true });
      expect((await h.doCall('/stats')).outbox_pending).toBe(1);
      expect(await h.db.prepare('SELECT sha FROM notes WHERE path=?').bind(op.path).first()).toBeNull();
    } finally { await h.close(); }
  });

  it('defers D1 failures without consuming attempts, stops the whole queue until reset, and recovers across process restart', async () => {
    const h = await scenario();
    try {
      await h.restart('all', ALERT);
      for (let i = 1; i <= 3; i++) await h.write(i, 'Batch' + i + '.md', 'synthetic quartz' + i);
      const report = await h.sync();
      expect.soft(report.status).toBe(200);
      expect.soft(report.data).toMatchObject({ quota_deferred: true, complete: false, failed_this_batch: 1, processed: 0, continue: false, remaining: 3 });
      expect.soft(Date.parse(report.data.next_retry_at)).toBe(RESET + 120_000);
      const stats = await h.doCall('/stats');
      expect(stats).toMatchObject({ outbox_pending: 3, dead_letter_count: 0, quota_pause_until: RESET + 120_000 });
      expect((await h.doCall('/outbox?limit=8')).items).toEqual([]);
      // D1 rejected the chunk transaction, so no orphan vector was published.
      expect((await h.bindings.VECTORIZE.query(Array(384).fill(0), { topK: 10 })).count).toBe(0);
      // Restart while the daily quota is still exhausted, then simulate the next cron pass.
      await h.restart('all', ALERT + 900_000);
      const next = await h.sync();
      expect.soft(next.status).toBe(200);
      expect.soft(next.data.failed_this_batch).toBe(0);
      expect.soft((await h.doCall('/outbox?limit=8')).items).toEqual([]);
      expect.soft(next.data.quota_deferred).toBe(true);
      expect.soft((await h.doCall('/stats')).dead_letter_count).toBe(0);
      await h.restart('none', AFTER);
      const ready = await h.doCall('/outbox?limit=8');
      expect(ready.items).toHaveLength(3);
      expect(ready.items.every((item: any) => item.attempts === 0)).toBe(true);
      const recovered = await h.sync();
      expect(recovered.data).toMatchObject({ complete: true, remaining: 0, processed: 3 });
      expect((await h.doCall('/stats')).outbox_pending).toBe(0);
      expect((await h.search('quartz3')).data.results.map((r: any) => r.id)).toContain('Batch3.md');
    } finally { await h.close(); }
  });

  it('does not report a previously complete search snapshot as current during a total D1 write block', async () => {
    const h = await scenario();
    try {
      await h.write(1, 'Baseline.md', 'previously indexed amber');
      expect((await h.sync()).data.complete).toBe(true);
      await h.restart('all', ALERT);
      const latest = await h.write(2, 'Missing.md', 'synthetic zirconiumneedle');
      expect((await h.api('/api/status')).data.sync).toMatchObject({ complete: false, remaining: 1 });
      await h.sync();
      expect((await h.api('/api/note?path=Missing.md')).data.sha).toBe(latest.sha);
      const search = await h.search('zirconiumneedle');
      expect(search.status).toBe(200);
      expect(search.data.results).toEqual([]);
      // The same mirrorStatus is exposed by search, /api/status and MCP sync_status.
      expect.soft(search.data.status.sync?.complete).toBe(false);
      expect.soft(search.data.status.sync?.quota_deferred).toBe(true);
      expect.soft(search.data.status.sync?.remaining).toBeGreaterThanOrEqual(1);
      expect.soft((await h.api('/api/status')).data.sync?.complete).toBe(false);
    } finally { await h.close(); }
  });

  it('does not let an older deferred revision overwrite a newer indexed revision after reset', async () => {
    const h = await scenario();
    try {
      await h.restart('all', ALERT);
      const older = await h.write(1, 'Revision.md', 'obsolete amberneedle');
      await h.sync();
      expect((await h.doCall('/stats')).outbox_pending).toBe(1);
      const newer = await h.write(2, 'Revision.md', 'current cobaltneedle', older.sha);
      // Provider writes resume at midnight, before OSE's two-minute deferral buffer expires.
      await h.restart('none', RESET + 60_000);
      await h.sync();
      // A correct implementation may either pause both or index the newest; after the buffer it must converge.
      await h.restart('none', AFTER);
      const recovered = await h.sync();
      expect(recovered.data.complete).toBe(true);
      expect((await h.api('/api/note?path=Revision.md')).data.sha).toBe(newer.sha);
      expect.soft(await h.db.prepare('SELECT sha FROM notes WHERE path=?').bind('Revision.md').first()).toMatchObject({ sha: newer.sha });
      expect.soft((await h.search('cobaltneedle')).data.results.map((r: any) => r.id)).toContain('Revision.md');
      expect.soft((await h.search('amberneedle')).data.results.map((r: any) => r.id)).not.toContain('Revision.md');
    } finally { await h.close(); }
  });

  it('retains/replays link work when quota hits after note indexing but before the link batch', async () => {
    const h = await scenario();
    try {
      await h.write(1, 'Target.md', 'synthetic target');
      expect((await h.sync()).data.complete).toBe(true);
      await h.restart('links', ALERT);
      const source = await h.write(2, 'Source.md', 'synthetic [[Target]]');
      expect((await h.sync()).data.quota_deferred).toBe(true);
      expect((await h.doCall('/stats')).outbox_pending).toBe(1);
      expect(await h.doCall('/status?operation_id=' + source.operation_id)).toMatchObject({ cloud_committed: true, index_outbox_state: 'pending' });
      // Quota boundary: note D1 transaction succeeded, link transaction was rejected.
      expect(await h.db.prepare('SELECT sha FROM notes WHERE path=?').bind('Source.md').first()).not.toBeNull();
      expect((await h.db.prepare('SELECT * FROM links WHERE source=?').bind('Source.md').all()).results).toEqual([]);
      await h.restart('none', AFTER);
      const recovered = await h.sync();
      expect(recovered.data.complete).toBe(true);
      expect((await h.db.prepare('SELECT target FROM links WHERE source=?').bind('Source.md').all()).results).toEqual([{ target: 'Target.md' }]);
      expect(await h.doCall('/status?operation_id=' + source.operation_id)).toMatchObject({ index_outbox_state: 'settled' });
    } finally { await h.close(); }
  });
  it('skips a superseded event with its own backoff, including a rename whose source was recreated', async () => {
    const h = await scenario();
    try {
      const original = await h.write(1, 'Old.md', 'original tokenobsolete');
      expect((await h.sync()).data.complete).toBe(true);
      const renamed = await h.doCall('/mutate', { op_id: 'd1-quota-regression-0002',
        kind: 'rename', old_path: 'Old.md', path: 'New.md', expected_sha: original.sha });
      await h.doCall('/outbox/fail', { seq: renamed.seq, error: 'Synthetic temporary non-quota failure' });
      const recreated = await h.write(3, 'Old.md', 'recreated tokenrecreated');
      const edited = await h.write(4, 'New.md', 'edited tokenedited', renamed.sha);
      const pass = await h.sync();
      expect(pass.data).toMatchObject({ complete: false, remaining: 1, processed: 2 });
      await h.restart('none', BEFORE + 30_000);
      const recovered = await h.sync();
      expect(recovered.data).toMatchObject({ complete: true, remaining: 0 });
      expect(await h.db.prepare('SELECT path,sha FROM notes ORDER BY path').all()).toMatchObject({
        results: [{ path: 'New.md', sha: edited.sha }, { path: 'Old.md', sha: recreated.sha }],
      });
      expect((await h.search('tokenedited')).data.results.map((r: any) => r.id)).toEqual(['New.md']);
      expect((await h.search('tokenrecreated')).data.results.map((r: any) => r.id)).toEqual(['Old.md']);
    } finally { await h.close(); }
  });

  it('preserves complete=false when only the D1 completion checkpoint write is blocked', async () => {
    const h = await scenario();
    try {
      await h.write(1, 'Baseline.md', 'synthetic before');
      expect((await h.sync()).data.complete).toBe(true);
      await h.restart('state', ALERT);
      await h.write(2, 'After.md', 'synthetic after');
      const blocked = await h.sync();
      expect(blocked.data).toMatchObject({ processed: 1, remaining: 0, complete: false, quota_deferred: true });
      expect((await h.api('/api/status')).data.sync).toMatchObject({ complete: false, quota_deferred: true });
      await h.restart('none', AFTER);
      expect((await h.api('/api/status')).data.sync.complete).toBe(false);
      expect((await h.sync()).data).toMatchObject({ complete: true, quota_deferred: false, processed: 0 });
      expect((await h.api('/api/status')).data.sync.complete).toBe(true);
    } finally { await h.close(); }
  });

  it('keeps dead-lettered notes incomplete and never labels ordinary backoff a quota pause', async () => {
    const h = await scenario();
    try {
      const bad = await h.write(1, 'Bad.md', 'synthetic poison');
      await h.doCall('/outbox/fail', { seq: bad.seq, error: 'Bad synthetic note' });
      expect((await h.api('/api/status')).data.sync).toMatchObject({ complete: false, quota_deferred: false, deferred_count: 1 });
      for (let i = 0; i < 4; i++) await h.doCall('/outbox/fail', { seq: bad.seq, error: 'Bad synthetic note' });
      expect((await h.sync()).data).toMatchObject({ dead_letter_count: 1, remaining: 1, complete: false, quota_deferred: false });
      expect((await h.api('/api/status')).data.sync.complete).toBe(false);
      await h.write(2, 'Bad.md', 'synthetic repaired', bad.sha);
      expect((await h.sync()).data).toMatchObject({ dead_letter_count: 0, remaining: 0, complete: true });
    } finally { await h.close(); }
  });

  it('reports unknown freshness rather than complete if D1 status reads fail', async () => {
    const h = await scenario();
    try {
      await h.write(1, 'Ready.md', 'synthetic ready');
      expect((await h.sync()).data.complete).toBe(true);
      await h.restart('reads', ALERT);
      const result = await h.api('/api/status');
      expect(result.status).toBe(200);
      expect(result.data.sync).toMatchObject({ complete: false, freshness_unknown: true });
    } finally { await h.close(); }
  });

});
