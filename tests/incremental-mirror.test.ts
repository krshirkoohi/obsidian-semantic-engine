import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { harness, ORIGIN, PASSWORD } from './helpers';
import { vaultDoName } from '../src/worker/vault-do';

async function oauthToken(h: Awaited<ReturnType<typeof harness>>) {
  const reg = (await (
    await h.call('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Phase3 Client',
        redirect_uris: ['https://client.example/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    })
  ).json()) as any;
  const verifier = Array.from(randomBytes(48), b => b.toString(16).padStart(2, '0')).join('');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const consent = await h.call(
    '/authorize?' +
      new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: 'https://client.example/callback',
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: ORIGIN + '/mcp',
        state: 'p3',
      })
  );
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
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: reg.client_id,
        redirect_uri: 'https://client.example/callback',
        code,
        code_verifier: verifier,
        resource: ORIGIN + '/mcp',
      }).toString(),
    })
  ).json()) as any;
  return tok.access_token as string;
}

async function rpc(h: Awaited<ReturnType<typeof harness>>, access: string, name: string, args: any) {
  const res = await h.call('/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as any;
  expect(body.result.isError).not.toBe(true);
  return JSON.parse(body.result.content[0].text);
}

describe('Phase 3: Incremental outbox mirror, targeted link graph and R2-backed fetch', () => {
  it('indexes from outbox without duplicating note content in D1, resolves links incrementally, and propagates rename and delete', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const p1 = await (
        await h.api('/api/sync/push', 'POST', {
          operations: [
            { op_id: 'p3-create-target-001', kind: 'write', path: 'Topics/Physics.md', expected_sha: null, content: '# Physics\nQuantum thermodynamics notes.' },
            { op_id: 'p3-create-source-002', kind: 'write', path: 'Journal/Today.md', expected_sha: null, content: '# Today\nStudied [[Topics/Physics]] with amber lantern.' },
          ],
        })
      ).json() as any;
      expect(p1.results.every((r: any) => r.ok)).toBe(true);

      const report1 = await h.sync();
      expect(report1.complete).toBe(true);
      expect(report1.indexed_notes).toBe(2);

      // D1 notes.content is intentionally empty in DO mode (no duplicate full-note storage in D1)
      const row = await h.db.prepare('SELECT content, sha, tenant_id, vault_id FROM notes WHERE path = ?').bind('Journal/Today.md').first<any>();
      expect(row.content).toBe('');
      expect(row.tenant_id).toBe('default');
      expect(row.vault_id).toBe('default');

      // MCP fetch and get_context seamlessly read the full body from R2
      const access = await oauthToken(h);
      const fetched = await rpc(h, access, 'fetch', { id: 'Journal/Today.md' });
      expect(fetched.text).toContain('amber lantern');

      const ctx = await rpc(h, access, 'get_context', { path: 'Journal/Today.md' });
      expect(ctx.note.content).toContain('amber lantern');
      expect(ctx.linked_notes.map((l: any) => l.path)).toEqual(['Topics/Physics.md']);

      // Search finds chunks normally
      const s1 = await (await h.api('/api/search', 'POST', { query: 'amber lantern' })).json() as any;
      expect(s1.results.map((r: any) => r.id)).toContain('Journal/Today.md');

      // Rename Journal/Today.md -> Journal/Archived.md retires old path and updates links incrementally
      const todaySha = p1.results[1].sha;
      const p2 = await (
        await h.api('/api/sync/push', 'POST', {
          operations: [{ op_id: 'p3-rename-source-003', kind: 'rename', old_path: 'Journal/Today.md', path: 'Journal/Archived.md', expected_sha: todaySha }],
        })
      ).json() as any;
      expect(p2.results[0].ok).toBe(true);
      expect((await h.sync()).complete).toBe(true);

      const s2 = await (await h.api('/api/search', 'POST', { query: 'amber lantern' })).json() as any;
      expect(s2.results.map((r: any) => r.id)).toContain('Journal/Archived.md');
      expect(s2.results.map((r: any) => r.id)).not.toContain('Journal/Today.md');

      // Delete removes note from search and links
      const del = await (
        await h.api('/api/sync/push', 'POST', {
          operations: [{ op_id: 'p3-delete-source-004', kind: 'delete', path: 'Journal/Archived.md', expected_sha: p2.results[0].sha }],
        })
      ).json() as any;
      expect(del.results[0].ok).toBe(true);
      expect((await h.sync()).complete).toBe(true);

      const s3 = await (await h.api('/api/search', 'POST', { query: 'amber lantern' })).json() as any;
      expect(s3.results.map((r: any) => r.id)).not.toContain('Journal/Archived.md');
      const linksAfter = await h.db.prepare('SELECT * FROM links').all();
      expect(linksAfter.results).toEqual([]);
    } finally {
      await h.close();
    }
  });
  it('does not acknowledge indexing via MCP until the durable outbox work is settled', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const access = await oauthToken(h);
      const ns = h.bindings.VAULT as DurableObjectNamespace;
      const stub = ns.get(ns.idFromName(vaultDoName({ tenantId: 'default', vaultId: 'default' })));
      const op = { op_id: 'index-receipt-check-001', kind: 'write', path: 'Receipt.md',
        expected_sha: null, content: 'Synthetic pending index receipt' };
      const committed = await (await stub.fetch('https://vault.internal/mutate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tenant-Id': 'default', 'X-Vault-Id': 'default' },
        body: JSON.stringify(op),
      })).json() as { sha: string; seq: number };
      // Model the exact boundary after D1 commits but before vector/link work
      // finishes: the row has the current SHA, while the outbox is still pending.
      await h.db.prepare('INSERT INTO notes(path,sha,source_commit,title,content,properties,tags,aliases,indexed_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .bind(op.path, committed.sha, String(committed.seq), 'Receipt', '', '{}', '[]', '[]', new Date().toISOString()).run();
      const pending = await rpc(h, access, 'get_write_status', { operation_id: op.op_id });
      expect(pending).toMatchObject({ cloud_committed: true, delivery: 'pending', index_state: 'pending', index_outbox_state: 'pending' });
      expect((await h.sync()).complete).toBe(true);
      const indexed = await rpc(h, access, 'get_write_status', { operation_id: op.op_id });
      expect(indexed).toMatchObject({ cloud_committed: true, delivery: 'pending', index_state: 'indexed', index_outbox_state: 'settled' });
    } finally { await h.close(); }
  });

});
