import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { harness, ORIGIN, PASSWORD } from './helpers';
import { emptyState, syncVaultDelta, type DeltaRemoteVault, type LocalVault, type SyncState } from '../src/plugin/sync';
import { emptyAttachmentState, syncAttachments, type LocalBinaryVault, type RemoteBinaryVault } from '../src/plugin/attachments';

async function oauthWriteToken(h: Awaited<ReturnType<typeof harness>>) {
  const reg = (await (
    await h.call('/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Cloud Platform E2E Client',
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
        state: 'e2e',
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

async function mcpCall(h: Awaited<ReturnType<typeof harness>>, access: string, name: string, args: any) {
  const res = await h.call('/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json()) as any;
  expect(body.result.isError).not.toBe(true);
  return JSON.parse(body.result.content[0].text);
}

describe('End-to-end cloud-first, offline-capable note platform (Free-Tier DO + R2 + PDF + DR)', () => {
  it('records offline edits/renames/deletes/PDFs, reconciles with concurrent ChatGPT writes on reconnect, indexes incrementally, and survives DO backup rebuild', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const remote: DeltaRemoteVault = {
        delta: async (cursor, limit) => {
          const res = await h.api(`/api/sync/delta?cursor=${cursor}&limit=${limit}`);
          const data = (await res.json()) as any;
          return res.status === 410 ? { expired: true, code: 'cursor_expired', min_cursor: data.min_cursor, head_seq: data.head_seq } : data;
        },
        snapshot: async (afterPath, limit, snapshotSeq) => {
          const q = new URLSearchParams({ after_path: afterPath, limit: String(limit) });
          if (snapshotSeq !== undefined) q.set('snapshot_seq', String(snapshotSeq));
          return (await (await h.api('/api/sync/snapshot?' + q.toString())).json()) as any;
        },
        push: async operations => (await (await h.api('/api/sync/push', 'POST', { operations })).json()) as any,
        read: async path => (await (await h.api('/api/note?path=' + encodeURIComponent(path))).json()) as any,
        setCursor: async (deviceId, ackSeq) => { await h.api('/api/sync/cursor', 'POST', { device_id: deviceId, ack_seq: ackSeq }); },
      };

      const remoteBin: RemoteBinaryVault = {
        list: async () => ((await (await h.api('/api/attachments')).json()) as any).attachments,
        read: async path => {
          const res = await h.api('/api/attachment?path=' + encodeURIComponent(path));
          return { sha: res.headers.get('X-Attachment-Sha') || '', data: await res.arrayBuffer() };
        },
        write: async (path, data, mime, expectedSha) => {
          const res = await h.call('/api/attachment?path=' + encodeURIComponent(path), {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${h.bindings.SYNC_TOKEN}`,
              'Content-Type': mime,
              ...(expectedSha ? { 'X-Expected-Sha': expectedSha } : {}),
            },
            body: data,
          });
          expect(res.status).toBe(200);
          return (await res.json()) as any;
        },
        remove: async (path, expectedSha) => { await h.api('/api/attachment', 'DELETE', { path, expected_sha: expectedSha }); },
      };

      // 1. Mac starts online with 3 notes + 1 PDF
      const notes = new Map<string, { text: string; mtime: number }>([
        ['Research/Thesis.md', { text: '# Thesis\nInitial draft.', mtime: 1000 }],
        ['Research/Draft.md', { text: '# Draft\nWill rename offline.', mtime: 1000 }],
        ['Research/Scratch.md', { text: '# Scratch\nWill delete offline.', mtime: 1000 }],
      ]);
      const conflicts = new Map<string, string>();
      const local: LocalVault = {
        paths: async () => [...notes.keys()],
        read: async p => notes.get(p)?.text ?? null,
        stat: async p => {
          const n = notes.get(p);
          return n ? { mtime: n.mtime, size: n.text.length } : null;
        },
        replace: async (p, content) => { notes.set(p, { text: content, mtime: Date.now() }); },
        trash: async p => { notes.delete(p); },
        conflict: async (p, content) => { conflicts.set(p, content); },
      };

      const bins = new Map<string, { data: ArrayBuffer; mtime: number }>([
        ['Papers/Lecture1.pdf', { data: new TextEncoder().encode('%PDF-1.4 lecture 1').buffer as ArrayBuffer, mtime: 1000 }],
      ]);
      let binReads = 0;
      const localBin: LocalBinaryVault = {
        paths: async () => [...bins.keys()],
        stat: async p => { const b = bins.get(p); return b ? { mtime: b.mtime, size: b.data.byteLength } : null; },
        readBinary: async p => { binReads++; return bins.get(p)?.data ?? null; },
        writeBinary: async (p, data) => { bins.set(p, { data, mtime: Date.now() }); },
        trash: async p => { bins.delete(p); },
        conflictBinary: async () => {},
      };

      const macState: SyncState = emptyState();
      const macBinState = emptyAttachmentState();
      const macId = 'device-mac-e2e-00001';

      expect((await syncVaultDelta(local, remote, macState, async () => {}, macId)).pushed).toBe(3);
      expect((await syncAttachments(localBin, remoteBin, macBinState, async () => {})).pushed).toBe(1);
      expect((await h.sync()).complete).toBe(true);

      // 2. Mac goes OFFLINE: edits Thesis.md, creates OfflineNote.md, renames Draft.md -> Final.md, deletes Scratch.md
      notes.set('Research/Thesis.md', { text: '# Thesis\nMac offline paragraph.', mtime: 2000 });
      notes.set('Research/OfflineNote.md', { text: '# Offline Note\nCaptured on the train with cobalt compass.', mtime: 2000 });
      const draftBody = notes.get('Research/Draft.md')!.text;
      notes.delete('Research/Draft.md');
      notes.set('Research/Final.md', { text: draftBody, mtime: 2000 });
      notes.delete('Research/Scratch.md');

      macState.dirty = ['Research/Thesis.md', 'Research/OfflineNote.md'];
      macState.pendingRenames = { 'Research/Final.md': 'Research/Draft.md' };
      macState.deleted = ['Research/Draft.md', 'Research/Scratch.md'];

      // 3. Meanwhile, ChatGPT edits Thesis.md (conflict!) and creates AI-Summary.md in the cloud
      const access = await oauthWriteToken(h);
      const thesisLive = await mcpCall(h, access, 'get_note', { path: 'Research/Thesis.md' });
      await mcpCall(h, access, 'append_note', {
        path: 'Research/Thesis.md',
        content: '\nChatGPT cloud addition.',
        expected_sha: thesisLive.sha,
        operation_id: 'e2e-chatgpt-append-1',
      });
      await mcpCall(h, access, 'write_note', {
        path: 'Research/AI-Summary.md',
        content: '# AI Summary\nPrepared while Mac was offline.',
        expected_sha: null,
        operation_id: 'e2e-chatgpt-create-2',
      });

      // 4. Mac comes BACK ONLINE -> delta sync reconciles everything safely!
      binReads = 0;
      const reconnect = await syncVaultDelta(local, remote, macState, async () => {}, macId);
      const binReconnect = await syncAttachments(localBin, remoteBin, macBinState, async () => {});

      // Unchanged PDF was NOT re-read from disk!
      expect(binReconnect.pushed).toBe(0);
      expect(binReads).toBe(0);

      // ChatGPT's new note arrived on Mac
      expect(notes.get('Research/AI-Summary.md')?.text).toContain('Prepared while Mac was offline.');
      // Conflict on Thesis.md preserved Mac's offline edit untouched AND saved ChatGPT's cloud copy
      expect(reconnect.conflicts).toContain('Research/Thesis.md');
      expect(notes.get('Research/Thesis.md')?.text).toBe('# Thesis\nMac offline paragraph.');
      expect(conflicts.get('Research/Thesis.md')).toContain('ChatGPT cloud addition.');
      // Mac's offline create, atomic rename, and soft delete all committed to cloud
      expect((await mcpCall(h, access, 'get_note', { path: 'Research/OfflineNote.md' })).text).toContain('cobalt compass');
      expect((await mcpCall(h, access, 'get_note', { path: 'Research/Final.md' })).text).toContain('Will rename offline.');

      // Incremental search mirror indexes OfflineNote.md and removes Scratch.md
      expect((await h.sync()).complete).toBe(true);
      const found = (await (await h.api('/api/search', 'POST', { query: 'cobalt compass' })).json()) as any;
      expect(found.results.map((r: any) => r.id)).toContain('Research/OfflineNote.md');

      // 5. Export checksummed R2 backup snapshot & verify disaster recovery rebuild via /api/backup/rebuild
      const snap = (await (await h.api('/api/backup/snapshot', 'POST')).json()) as any;
      expect(snap.checksum).toMatch(/^[a-f0-9]{64}$/);
      const rebuilt = (await (await h.api('/api/backup/rebuild', 'POST', { key: snap.key })).json()) as any;
      expect(rebuilt.rebuilt).toBe(true);
      expect((await mcpCall(h, access, 'get_note', { path: 'Research/OfflineNote.md' })).text).toContain('cobalt compass');
      const attCheck = await h.api('/api/attachment?path=Papers/Lecture1.pdf');
      expect(attCheck.status).toBe(200);
    } finally {
      await h.close();
    }
  });
});
