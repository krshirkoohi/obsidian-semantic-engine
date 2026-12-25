import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { harness, ORIGIN, PASSWORD } from './helpers';
import { digest } from '../src/shared';
import { emptyState, syncVaultDelta, type DeltaRemoteVault, type LocalVault } from '../src/plugin/sync';
import { outboxRowFreshness, r2AttachmentKey, r2Prefix, r2RevisionKey, RESTORE_VERIFY_BATCH, vaultDoName, type VaultScope } from '../src/worker/vault-do';

type H = Awaited<ReturnType<typeof harness>>;
const DEFAULT_SCOPE: VaultScope = { tenantId: 'default', vaultId: 'default' };
let opCounter = 0;
const opId = (label: string) => `${label.replace(/[^a-zA-Z0-9]/g, '').slice(0, 40)}-${String(++opCounter).padStart(8, '0')}-medaudit`;

function doCaller(h: H, scope: VaultScope = DEFAULT_SCOPE, nameOverride?: string) {
  const ns = h.bindings.VAULT as DurableObjectNamespace;
  const stub = ns.get(ns.idFromName(nameOverride ?? vaultDoName(scope)));
  return async (path: string, method = 'GET', body?: unknown) => {
    const res = await stub.fetch('https://vault.internal' + path, {
      method,
      headers: { 'X-Tenant-Id': scope.tenantId, 'X-Vault-Id': scope.vaultId, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json()) as any };
  };
}

async function push(h: H, op: Record<string, unknown>) {
  const res = (await (await h.api('/api/sync/push', 'POST', { operations: [{ op_id: opId(String(op.kind)), ...op }] })).json()) as any;
  return res.results[0];
}

// Commits through the coordinator directly. Unlike /api/sync/push this does not
// kick a background mirror run, so the test controls when the queue is processed.
async function mutate(h: H, op: Record<string, unknown>) {
  const res = await doCaller(h)('/mutate', 'POST', { op_id: opId(String(op.kind)), ...op });
  expect(res.status, JSON.stringify(res.data)).toBe(200);
  return res.data as { seq: number; sha: string };
}

async function oauthWriteToken(h: H) {
  const reg = (await (
    await h.call('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Medium Audit Client', redirect_uris: ['https://client.example/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
    })
  ).json()) as any;
  const verifier = Array.from(randomBytes(48), b => b.toString(16).padStart(2, '0')).join('');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const consent = await h.call('/authorize?' + new URLSearchParams({ client_id: reg.client_id, redirect_uri: 'https://client.example/callback', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource: ORIGIN + '/mcp', state: 'ma' }));
  const html = await consent.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)![1];
  const cookie = consent.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
  const approved = await h.call('/authorize', {
    method: 'POST',
    headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle, decision: 'approve', password: PASSWORD, write: 'yes' }).toString(),
    redirect: 'manual',
  });
  const code = new URL(approved.headers.get('Location')!).searchParams.get('code')!;
  const tok = (await (
    await h.call('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: reg.client_id, redirect_uri: 'https://client.example/callback', code, code_verifier: verifier, resource: ORIGIN + '/mcp' }).toString(),
    })
  ).json()) as any;
  return tok.access_token as string;
}

async function mcpCall(h: H, access: string, name: string, args: any) {
  const res = await h.call('/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as any;
  expect(body.result.isError, JSON.stringify(body.result)).not.toBe(true);
  return JSON.parse(body.result.content[0].text);
}

describe('Finding 6: index queue never applies an older change over a newer one', () => {
  it('reports rows a newer change overtook (pure check)', () => {
    expect(outboxRowFreshness({ seq: 5, old_path: null }, { updated_seq: 5 }, null)).toEqual({ superseded: false, old_path: null });
    expect(outboxRowFreshness({ seq: 5, old_path: null }, { updated_seq: 9 }, null)).toEqual({ superseded: true, old_path: null });
    expect(outboxRowFreshness({ seq: 5, old_path: null }, null, null)).toEqual({ superseded: false, old_path: null });
    // Rename's old_path: re-created later and live -> skip the delete; deleted again -> keep it.
    expect(outboxRowFreshness({ seq: 5, old_path: 'A.md' }, { updated_seq: 5 }, { updated_seq: 7, deleted: 0 })).toEqual({ superseded: false, old_path: null });
    expect(outboxRowFreshness({ seq: 5, old_path: 'A.md' }, { updated_seq: 5 }, { updated_seq: 7, deleted: 1 })).toEqual({ superseded: false, old_path: 'A.md' });
    expect(outboxRowFreshness({ seq: 5, old_path: 'A.md' }, { updated_seq: 5 }, { updated_seq: 5, deleted: 1 })).toEqual({ superseded: false, old_path: 'A.md' });
  });

  it('drops older queued rows (including failed and dead-lettered ones) for path and old_path, keeping effects on other paths', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const callDo = doCaller(h);
      const rows = async () => (await callDo('/outbox?limit=100')).data.items as any[];

      // An older failed (backing-off) edit is removed when a newer edit commits.
      const a1 = await mutate(h, { kind: 'write', path: 'A.md', expected_sha: null, content: '# A\nv1' });
      await callDo('/outbox/fail', 'POST', { seq: a1.seq, error: 'Invalid YAML' });
      const a2 = await mutate(h, { kind: 'write', path: 'A.md', expected_sha: a1.sha, content: '# A\nv2' });
      let stats = (await callDo('/stats')).data;
      expect(stats.outbox_pending).toBe(1);
      expect((await rows()).map(r => r.seq)).toEqual([a2.seq]);

      // A dead-lettered edit followed by a delete leaves only the delete.
      for (let i = 0; i < 5; i++) await callDo('/outbox/fail', 'POST', { seq: a2.seq, error: 'Invalid YAML' });
      expect((await callDo('/stats')).data.dead_letter_count).toBe(1);
      const a3 = await mutate(h, { kind: 'delete', path: 'A.md', expected_sha: a2.sha });
      stats = (await callDo('/stats')).data;
      expect(stats.dead_letter_count).toBe(0);
      expect((await rows()).map(r => [r.seq, r.path, r.deleted])).toEqual([[a3.seq, 'A.md', 1]]);
      await callDo('/outbox/ack', 'POST', { seq: a3.seq });

      // Pending rename R -> S, then an edit of S: the rename row keeps only its "delete R" effect.
      const r1 = await mutate(h, { kind: 'write', path: 'R.md', expected_sha: null, content: '# R' });
      await callDo('/outbox/ack', 'POST', { seq: r1.seq });
      const r2 = await mutate(h, { kind: 'rename', path: 'S.md', old_path: 'R.md', expected_sha: r1.sha });
      const r3 = await mutate(h, { kind: 'write', path: 'S.md', expected_sha: r2.sha, content: '# S\nedited' });
      expect((await rows()).map(r => [r.seq, r.path, r.old_path, r.deleted, r.superseded])).toEqual([
        [r2.seq, 'R.md', null, 1, false],
        [r3.seq, 'S.md', null, 0, false],
      ]);
      await callDo('/outbox/ack', 'POST', { seq: r2.seq });
      await callDo('/outbox/ack', 'POST', { seq: r3.seq });

      // Pending rename T -> U, then T is created again: the rename keeps indexing U but must not delete the new T.
      const t1 = await mutate(h, { kind: 'write', path: 'T.md', expected_sha: null, content: '# T' });
      await callDo('/outbox/ack', 'POST', { seq: t1.seq });
      const t2 = await mutate(h, { kind: 'rename', path: 'U.md', old_path: 'T.md', expected_sha: t1.sha });
      const t3 = await mutate(h, { kind: 'write', path: 'T.md', expected_sha: null, content: '# T again' });
      expect((await rows()).map(r => [r.seq, r.path, r.old_path, r.deleted])).toEqual([
        [t2.seq, 'U.md', null, 0],
        [t3.seq, 'T.md', null, 0],
      ]);
    } finally {
      await h.close();
    }
  });

  it('a retried older failure can no longer re-index stale text or revive a deleted note in the search mirror', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    const ai = h.bindings.AI as any;
    try {
      const callDo = doCaller(h);
      // v1 fails permanently once (attempt spent, in backoff) ...
      await ai.setFailure('Embedding service returned an invalid shape.');
      const v1 = await mutate(h, { kind: 'write', path: 'Stale.md', expected_sha: null, content: '# Stale\nquartz obsolete wording' });
      const g1 = await mutate(h, { kind: 'write', path: 'Gone.md', expected_sha: null, content: '# Gone\nmarigold vanished note' });
      const failed = (await h.sync()) as any;
      expect(failed.failed_this_batch).toBe(2);
      await ai.setFailure(false);
      // ... then a newer edit and a delete are committed and indexed.
      const v2 = await mutate(h, { kind: 'write', path: 'Stale.md', expected_sha: v1.sha, content: '# Fresh\nsapphire current wording' });
      await mutate(h, { kind: 'delete', path: 'Gone.md', expected_sha: g1.sha });
      let done: any;
      for (let i = 0; i < 3 && !done?.complete; i++) done = await h.sync();
      expect(done.complete).toBe(true);
      // Nothing older is left to retry, even after an explicit dead-letter retry.
      const stats = (await callDo('/stats')).data;
      expect(stats.outbox_pending).toBe(0);
      expect(stats.dead_letter_count).toBe(0);
      await h.api('/api/index/retry', 'POST', {});
      await h.sync();
      const stale = await h.db.prepare('SELECT sha, active FROM notes WHERE path=?').bind('Stale.md').first<{ sha: string; active: number }>();
      expect(stale).toEqual({ sha: v2.sha, active: 1 });
      expect(await h.db.prepare('SELECT path FROM notes WHERE path=?').bind('Gone.md').first()).toBeNull();
      const found = (await (await h.api('/api/search', 'POST', { query: 'quartz obsolete wording' })).json()) as any;
      expect(found.results.filter((r: any) => r.id === 'Stale.md' && /quartz/.test(JSON.stringify(r)))).toHaveLength(0);
    } finally {
      await ai.setFailure(false);
      await h.close();
    }
  });
});

describe('Finding 7: history, revisions and restore follow renames', () => {
  it('lists history across renames, reads and restores pre-rename revisions (REST, DO and MCP)', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const callDo = doCaller(h);
      const v1 = await push(h, { kind: 'write', path: 'Old.md', expected_sha: null, content: '# Old\nfirst draft' });
      const v2 = await push(h, { kind: 'write', path: 'Old.md', expected_sha: v1.sha, content: '# Old\nsecond draft' });
      const v3 = await push(h, { kind: 'rename', path: 'New.md', old_path: 'Old.md', expected_sha: v2.sha });
      const v4 = await push(h, { kind: 'write', path: 'New.md', expected_sha: v3.sha, content: '# New\nafter rename' });
      expect([v1.ok, v2.ok, v3.ok, v4.ok]).toEqual([true, true, true, true]);

      const hist = (await (await h.api('/api/history?path=New.md')).json()) as any;
      expect(hist.versions.map((v: any) => [v.path, v.content])).toEqual([
        ['New.md', '# New\nafter rename'],
        ['New.md', '# Old\nsecond draft'],
        ['Old.md', '# Old\nsecond draft'],
        ['Old.md', '# Old\nfirst draft'],
      ]);
      expect(hist.truncated).toBe(false);
      // The old path's own history still ends at its tombstone.
      const oldHist = (await callDo('/history?path=Old.md')).data;
      expect(oldHist.versions.map((v: any) => v.deleted)).toEqual([true, false, false]);

      const rev = await callDo(`/revision?path=New.md&sha=${v1.sha}`);
      expect(rev.status).toBe(200);
      expect(rev.data).toMatchObject({ path: 'New.md', sha: v1.sha, content: '# Old\nfirst draft', revision_path: 'Old.md' });

      const restored = await push(h, { kind: 'restore', path: 'New.md', expected_sha: v4.sha, revision: v1.sha });
      expect(restored.ok).toBe(true);
      expect((await callDo('/read?path=New.md')).data.content).toBe('# Old\nfirst draft');

      // A second rename: the chain is followed across both.
      const v6 = await push(h, { kind: 'rename', path: 'Folder/Newest.md', old_path: 'New.md', expected_sha: restored.sha });
      expect(v6.ok).toBe(true);
      const chain = (await callDo('/history?path=Folder/Newest.md&limit=50')).data;
      expect(chain.versions.map((v: any) => v.path)).toEqual(['Folder/Newest.md', 'New.md', 'New.md', 'New.md', 'Old.md', 'Old.md']);

      // MCP revision tools.
      const access = await oauthWriteToken(h);
      const listed = await mcpCall(h, access, 'list_note_revisions', { path: 'Folder/Newest.md' });
      expect(listed.versions.map((v: any) => v.sha)).toContain(v2.sha);
      expect(listed.versions.every((v: any) => !('content' in v))).toBe(true);
      const got = await mcpCall(h, access, 'get_note_revision', { path: 'Folder/Newest.md', revision: v2.sha });
      expect(got).toMatchObject({ path: 'Folder/Newest.md', revision_path: 'Old.md', text: '# Old\nsecond draft' });
      const mcpRestore = await mcpCall(h, access, 'restore_revision', { path: 'Folder/Newest.md', revision: v2.sha, expected_sha: v6.sha, operation_id: opId('mcprestore') });
      expect(mcpRestore.sha).toMatch(/^[a-f0-9]{64}$/);
      expect((await mcpCall(h, access, 'get_note', { path: 'Folder/Newest.md' })).text).toContain('second draft');
    } finally {
      await h.close();
    }
  });

  it('follows renames recorded before revisions carried old_path, and still rejects a forged chain', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const scope: VaultScope = { tenantId: 'legacy', vaultId: 'chain' };
      const r2 = h.bindings.VAULT_R2 as R2Bucket;
      const putRev = async (rev: Record<string, unknown>) => {
        const encoded = JSON.stringify(rev);
        const sha = await digest(encoded);
        await r2.put(r2RevisionKey(scope, sha), encoded);
        return sha;
      };
      const at = '2026-11-01T00:00:00.000Z';
      // Pre-0.4.3 rename: the new path's first revision has no old_path field.
      const a1 = await putRev({ path: 'A.md', content: '# A\nlegacy one', previous: null, at });
      const tomb = await putRev({ path: 'A.md', content: null, previous: a1, at });
      const b1 = await putRev({ path: 'B.md', content: '# A\nlegacy one', previous: a1, at });
      // Forged: points into A's history with no rename recorded.
      const c1 = await putRev({ path: 'C.md', content: '# C', previous: a1, at });
      const head = (path: string, sha: string, seq: number, deleted = 0) => ({ path, path_lower: path.toLowerCase(), kind: 'note', sha, size: 10, mime: null, deleted, updated_seq: seq, updated_at: at });
      const op = (op_id: string, seq: number, path: string, old_path: string | null, kind: string, sha: string) => ({ op_id, seq, path, old_path, kind, sha, deleted: 0, fingerprint: 'f'.repeat(64), at });
      const payload = {
        version: 1, tenant_id: scope.tenantId, vault_id: scope.vaultId, head_seq: 3, min_retained_seq: 0, exported_at: at,
        heads: [head('A.md', tomb, 2, 1), head('B.md', b1, 2), head('C.md', c1, 3)],
        operations: [op('legacy-op-0000000001', 1, 'A.md', null, 'create', a1), op('legacy-op-0000000002', 2, 'B.md', 'A.md', 'rename', b1), op('legacy-op-0000000003', 3, 'C.md', null, 'create', c1)],
      };
      const key = `${r2Prefix(scope)}/backups/snapshot-3-legacy.json`;
      await r2.put(key, JSON.stringify({ checksum: await digest(JSON.stringify(payload)), payload }));
      const callDo = doCaller(h, scope);
      const rebuilt = await callDo('/rebuild-snapshot', 'POST', { key });
      expect(rebuilt.data.rebuilt).toBe(true);

      // The journal is empty after a rebuild, so this exercises the operations fallback.
      const hist = await callDo('/history?path=B.md');
      expect(hist.status).toBe(200);
      expect(hist.data.versions.map((v: any) => [v.path, v.sha])).toEqual([['B.md', b1], ['A.md', a1]]);
      expect((await callDo(`/revision?path=B.md&sha=${a1}`)).data.revision_path).toBe('A.md');
      const restore = await callDo('/mutate', 'POST', { op_id: opId('legacyrestore'), kind: 'restore', path: 'B.md', expected_sha: b1, revision: a1 });
      expect(restore.status).toBe(200);

      const forged = await callDo('/history?path=C.md');
      expect(forged.status).toBe(503);
      expect(forged.data.error).toBe('Invalid history chain.');
    } finally {
      await h.close();
    }
  });
});

describe('Finding 8: snapshot rebuild', () => {
  it('verifies note revisions and attachment blobs in pages, expires every device cursor and queues index deletes for paths missing from the snapshot', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const scope: VaultScope = { tenantId: 'acme', vaultId: 'paged' };
      const callDo = doCaller(h, scope);
      const total = RESTORE_VERIFY_BATCH + 5;
      for (let i = 0; i < total - 1; i++) {
        const r = await callDo('/mutate', 'POST', { op_id: opId(`paged${i}`), kind: 'write', path: `Notes/N${i}.md`, expected_sha: null, content: `# N${i}` });
        expect(r.status).toBe(200);
      }
      const ns = h.bindings.VAULT as DurableObjectNamespace;
      const stub = ns.get(ns.idFromName(vaultDoName(scope)));
      const attRes = await stub.fetch('https://vault.internal/attachment?path=' + encodeURIComponent('Files/doc.pdf'), {
        method: 'PUT',
        headers: { 'X-Tenant-Id': scope.tenantId, 'X-Vault-Id': scope.vaultId, 'X-Operation-Id': opId('attput'), 'Content-Type': 'application/pdf' },
        body: new TextEncoder().encode('%PDF-1.4 paged restore'),
      });
      expect(attRes.status).toBe(200);
      const exported = (await callDo('/export-snapshot', 'POST')).data;

      // Changes after the snapshot: a note the snapshot lacks, and a device that saw them.
      const extra = await callDo('/mutate', 'POST', { op_id: opId('extra'), kind: 'write', path: 'Extra.md', expected_sha: null, content: '# Extra' });
      await callDo('/cursor', 'POST', { device_id: 'device-phone-000001', ack_seq: extra.data.seq });
      const headBefore = (await callDo('/stats')).data.head_seq;

      const first = await callDo('/rebuild-snapshot', 'POST', { key: exported.key, indexed_paths: ['Ghost.md', 'Notes/N0.md'] });
      expect(first.status).toBe(200);
      expect(first.data).toMatchObject({ rebuilt: false, status: 'verifying', verified: RESTORE_VERIFY_BATCH, total });
      // Nothing replaced while verifying.
      expect((await callDo('/read?path=Extra.md')).status).toBe(200);

      // Finish (the alarm may already have done it).
      let status: any = null;
      for (let i = 0; i < 20; i++) {
        const step = (await callDo('/rebuild-continue', 'POST', {})).data;
        if (step.rebuilt || (step.status === 'idle' && step.last)) break;
        await new Promise(r => setTimeout(r, 100));
      }
      status = (await callDo('/rebuild-status')).data;
      expect(status.status).toBe('idle');
      expect(status.last).toMatchObject({ rebuilt: true, snapshot_head_seq: exported.head_seq, verified_objects: total, key: exported.key });
      expect(status.last.head_seq).toBeGreaterThan(headBefore);
      expect(status.last.index_deletes_queued).toBe(2); // Extra.md and Ghost.md

      const stats = (await callDo('/stats')).data;
      expect(stats.min_retained_seq).toBe(status.last.head_seq);
      expect(stats.head_seq).toBe(status.last.head_seq);
      expect((await callDo('/read?path=Extra.md')).status).toBe(404);
      // Even the device that was fully caught up must take snapshot recovery.
      expect((await callDo(`/delta?cursor=${headBefore}`)).status).toBe(410);
      expect((await callDo(`/delta?cursor=${stats.head_seq}`)).status).toBe(200);
      const items = (await callDo('/outbox?limit=100')).data.items as any[];
      expect(items.filter(i => i.deleted).map(i => i.path).sort()).toEqual(['Extra.md', 'Ghost.md']);
      expect(items.filter(i => !i.deleted)).toHaveLength(total);
      // New writes land after the new head.
      const after = await callDo('/mutate', 'POST', { op_id: opId('afterrebuild'), kind: 'write', path: 'After.md', expected_sha: null, content: '# After' });
      expect(after.data.seq).toBeGreaterThan(stats.head_seq);
    } finally {
      await h.close();
    }
  });

  it('refuses to replace state when an attachment blob is missing', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const scope: VaultScope = { tenantId: 'acme', vaultId: 'missingatt' };
      const callDo = doCaller(h, scope);
      const ns = h.bindings.VAULT as DurableObjectNamespace;
      const stub = ns.get(ns.idFromName(vaultDoName(scope)));
      await callDo('/mutate', 'POST', { op_id: opId('keep'), kind: 'write', path: 'Keep.md', expected_sha: null, content: '# Keep' });
      const att = (await (await stub.fetch('https://vault.internal/attachment?path=' + encodeURIComponent('Files/img.png'), {
        method: 'PUT',
        headers: { 'X-Tenant-Id': scope.tenantId, 'X-Vault-Id': scope.vaultId, 'X-Operation-Id': opId('attimg'), 'Content-Type': 'image/png' },
        body: new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
      })).json()) as any;
      const exported = (await callDo('/export-snapshot', 'POST')).data;
      await (h.bindings.VAULT_R2 as R2Bucket).delete(r2AttachmentKey(scope, att.sha));
      await callDo('/mutate', 'POST', { op_id: opId('later'), kind: 'write', path: 'Later.md', expected_sha: null, content: '# Later' });
      const res = await callDo('/rebuild-snapshot', 'POST', { key: exported.key });
      expect(res.status).toBe(503);
      expect(res.data.error).toMatch(/Missing R2 attachment blob/);
      expect((await callDo('/read?path=Later.md')).status).toBe(200);
      expect((await callDo('/rebuild-status')).data.status).toBe('failed');
    } finally {
      await h.close();
    }
  });

  it('end to end: the mirror drops notes missing from the snapshot and devices recover via snapshot', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      await push(h, { kind: 'write', path: 'Kept.md', expected_sha: null, content: '# Kept\nheliotrope survives' });
      expect(((await h.sync()) as any).complete).toBe(true);
      const snap = (await (await h.api('/api/backup/snapshot', 'POST')).json()) as any;
      await push(h, { kind: 'write', path: 'Lost.md', expected_sha: null, content: '# Lost\ntangerine disappears' });
      expect(((await h.sync()) as any).complete).toBe(true);
      expect(await h.db.prepare('SELECT path FROM notes WHERE path=?').bind('Lost.md').first()).not.toBeNull();
      const headBefore = ((await (await h.api('/api/sync/delta?cursor=0')).json()) as any).head_seq;

      const rebuilt = (await (await h.api('/api/backup/rebuild', 'POST', { key: snap.key })).json()) as any;
      expect(rebuilt.rebuilt).toBe(true);
      expect(rebuilt.index_deletes_queued).toBe(1);
      expect((await (await h.api('/api/backup/rebuild/status')).json() as any).status).toBe('idle');
      let done: any;
      for (let i = 0; i < 3 && !done?.complete; i++) done = await h.sync();
      expect(await h.db.prepare('SELECT path FROM notes WHERE path=?').bind('Lost.md').first()).toBeNull();
      expect(await h.db.prepare('SELECT path FROM notes WHERE path=?').bind('Kept.md').first()).not.toBeNull();
      expect((await h.api(`/api/sync/delta?cursor=${headBefore}`)).status).toBe(410);
    } finally {
      await h.close();
    }
  });

  it('plugin re-reads a snapshot when the server head is behind its cursor (state restored from an older backup)', async () => {
    const files = new Map<string, string>([['Mine.md', 'stale local']]);
    const local: LocalVault = {
      paths: async () => [...files.keys()],
      read: async p => files.get(p) ?? null,
      replace: async (p, c) => { files.set(p, c); },
      trash: async p => { files.delete(p); },
      conflict: async () => {},
    };
    const restoredSha = await digest('restored remote');
    let snapshots = 0;
    const remote: DeltaRemoteVault = {
      delta: async () => ({ expired: false, events: [], next_cursor: 40, has_more: false, head_seq: 40 }),
      snapshot: async () => { snapshots++; return { snapshot_seq: 40, notes: [{ path: 'Mine.md', sha: restoredSha, size: 15 }], next_after: null, has_more: false }; },
      push: async () => ({ head_seq: 40, results: [] }),
      read: async path => ({ path, sha: restoredSha, content: 'restored remote' }),
      setCursor: async () => {},
    };
    const state = emptyState();
    state.cursor = 500;
    state.files['Mine.md'] = { sha: 'a'.repeat(64), hash: await digest('stale local') };
    const res = await syncVaultDelta(local, remote, state, async () => {}, 'device-plugin-0000001');
    expect(snapshots).toBe(1);
    expect(state.cursor).toBe(40);
    expect(res.cursor).toBe(40);
    expect(files.get('Mine.md')).toBe('restored remote');
  });
});
