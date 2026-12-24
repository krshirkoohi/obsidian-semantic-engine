import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { harness, ORIGIN, PASSWORD } from './helpers';

async function oauthWriteToken(h: Awaited<ReturnType<typeof harness>>) {
  const reg = await (
    await h.call('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Phase2 MCP Client',
        redirect_uris: ['https://client.example/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    })
  ).json() as any;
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
        state: 'p2',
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
  const tok = await (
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
  ).json() as any;
  return tok.access_token as string;
}

async function rpc(h: Awaited<ReturnType<typeof harness>>, access: string, method: string, params: any = {}) {
  const response = await h.call('/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { response, body: (await response.json()) as any };
}

describe('Phase 2: HTTP delta sync API and VaultCoordinator-backed MCP', () => {
  it('enforces auth, Free-Tier batch bounds, partial conflicts, snapshot high-water mark races and cursor updates', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      // Unauthenticated requests fail closed
      expect((await h.call('/api/sync/delta?cursor=0')).status).toBe(401);
      expect((await h.call('/api/sync/snapshot')).status).toBe(401);
      expect((await h.call('/api/sync/push', { method: 'POST', body: '{}' })).status).toBe(401);

      // /api/config advertises delta_sync and Free-Tier limits
      const cfg = await (await h.api('/api/config')).json() as any;
      expect(cfg.delta_sync).toBe(true);
      expect(cfg.sync_limits.max_push_batch).toBe(20);

      // Reject >20 ops in a single push batch (Free-Tier 50-subrequest protection)
      const tooMany = Array.from({ length: 21 }, (_, i) => ({
        op_id: `oversized-batch-op-${String(i).padStart(2, '0')}`,
        kind: 'write',
        path: `Batch/Note-${i}.md`,
        expected_sha: null,
        content: `Note ${i}`,
      }));
      expect((await h.api('/api/sync/push', 'POST', { operations: tooMany })).status).toBe(400);

      // Push valid batch with 1 intentional stale conflict: valid ops commit, stale op returns 409 without aborting batch
      const p1 = await (
        await h.api('/api/sync/push', 'POST', {
          operations: [
            { op_id: 'push-batch-op-000001', kind: 'write', path: 'A.md', expected_sha: null, content: 'Alpha' },
            { op_id: 'push-batch-op-000002', kind: 'write', path: 'B.md', expected_sha: '0'.repeat(64), content: 'Stale' },
            { op_id: 'push-batch-op-000003', kind: 'write', path: 'C.md', expected_sha: null, content: 'Charlie' },
          ],
        })
      ).json() as any;
      expect(p1.results.map((r: any) => [r.op_id, r.ok, r.status])).toEqual([
        ['push-batch-op-000001', true, 200],
        ['push-batch-op-000002', false, 409],
        ['push-batch-op-000003', true, 200],
      ]);

      // Snapshot race: start snapshot pagination at snapshot_seq=2, commit a concurrent write at seq=3,
      // then catch up from cursor=snapshot_seq via /api/sync/delta so zero concurrent edits are missed.
      const snap1 = await (await h.api('/api/sync/snapshot?after_path=&limit=1')).json() as any;
      expect(snap1.snapshot_seq).toBe(2);
      expect(snap1.notes.map((n: any) => n.path)).toEqual(['A.md']);
      expect(snap1.has_more).toBe(true);

      // Concurrent edit lands during snapshot pagination
      const conc = await (
        await h.api('/api/sync/push', 'POST', {
          operations: [{ op_id: 'push-batch-op-000004', kind: 'write', path: 'D.md', expected_sha: null, content: 'Delta' }],
        })
      ).json() as any;
      expect(conc.head_seq).toBe(3);

      const snap2 = await (
        await h.api(`/api/sync/snapshot?after_path=${encodeURIComponent(snap1.next_after)}&limit=10&snapshot_seq=${snap1.snapshot_seq}`)
      ).json() as any;
      expect(snap2.notes.map((n: any) => n.path)).toContain('C.md');

      // Delta catch-up from snapshot_seq=2 immediately delivers D.md (seq 3)
      const catchup = await (await h.api(`/api/sync/delta?cursor=${snap1.snapshot_seq}&limit=50`)).json() as any;
      expect(catchup.events.map((e: any) => [e.seq, e.path])).toEqual([[3, 'D.md']]);

      // Record durable device cursor and export checksummed backup snapshot
      const cur = await (await h.api('/api/sync/cursor', 'POST', { device_id: 'device-phase2-000001', ack_seq: catchup.next_cursor })).json() as any;
      expect(cur.ack_seq).toBe(3);
      const bkp = await (await h.api('/api/backup/snapshot', 'POST')).json() as any;
      expect(bkp.head_seq).toBe(3);
      expect(bkp.checksum).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await h.close();
    }
  });

  it('exposes all 13 MCP tools backed by VaultCoordinator (write, append, history, revision, restore, delete, receipt)', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const access = await oauthWriteToken(h);
      const listed = await rpc(h, access, 'tools/list');
      expect(listed.body.result.tools).toHaveLength(13);

      const call = async (name: string, args: any) => {
        const r = await rpc(h, access, 'tools/call', { name, arguments: args });
        expect(r.body.result.isError).not.toBe(true);
        return JSON.parse(r.body.result.content[0].text);
      };

      const created = await call('write_note', { path: 'DO-Note.md', content: '# DO\nFirst line.', expected_sha: null, operation_id: 'do-mcp-create-000001' });
      const appended = await call('append_note', { path: 'DO-Note.md', content: '\nSecond line.', expected_sha: created.sha, operation_id: 'do-mcp-append-000002' });
      expect((await call('get_note', { path: 'DO-Note.md' })).text).toBe('# DO\nFirst line.\nSecond line.');

      const hist = await call('list_note_revisions', { path: 'DO-Note.md' });
      expect(hist.versions).toHaveLength(2);
      const rev1 = await call('get_note_revision', { path: 'DO-Note.md', revision: created.sha });
      expect(rev1.text).toBe('# DO\nFirst line.');

      // Device delivery receipt acknowledged via /api/ack
      const ackRes = await h.api('/api/ack', 'POST', {
        operation_id: 'do-mcp-append-000002',
        device_id: 'device-mcp-000000001',
        sha: appended.sha,
        status: 'applied',
      });
      expect(ackRes.status).toBe(200);
      const st = await call('get_write_status', { operation_id: 'do-mcp-append-000002' });
      expect(st.delivery).toBe('acknowledged');
      expect(st.applied_devices).toEqual(['device-mcp-000000001']);

      // Soft delete + restore
      await call('delete_note', { path: 'DO-Note.md', expected_sha: appended.sha, operation_id: 'do-mcp-delete-000003' });
      await call('restore_revision', { path: 'DO-Note.md', revision: created.sha, expected_sha: null, operation_id: 'do-mcp-restore-00004' });
      expect((await call('get_note', { path: 'DO-Note.md' })).text).toBe('# DO\nFirst line.');
    } finally {
      await h.close();
    }
  });
});
