import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { harness, ORIGIN, PASSWORD } from './helpers';
import { R2Vault } from '../src/worker/r2';
import { deliveryReceipt, emptyState, isConflictError, syncVault, type LocalVault, type RemoteVault, type SyncState } from '../src/plugin/sync';
import { HttpError, MAX_NOTE_BYTES } from '../src/shared';
import { searchNotes } from '../src/worker/search';
import type { Env } from '../src/worker/types';

function makeRemote(vault: R2Vault): RemoteVault {
  return {
    list: async () => (await vault.list()).notes,
    read: p => vault.read(p),
    write: (p, c, s) => vault.write(p, c, s),
    remove: async (p, s) => { await vault.remove(p, s); },
  };
}

function makeClient(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const copies = new Map<string, string>();
  let state: SyncState = emptyState();
  let persisted = JSON.stringify(state);
  const local: LocalVault = {
    paths: async () => [...files.keys()],
    read: async p => files.get(p) ?? null,
    replace: async (p, c, e) => {
      if ((files.get(p) ?? null) !== e) throw new Error('The local note changed during sync. Retry.');
      files.set(p, c);
    },
    trash: async (p, e) => {
      if (files.get(p) !== e) throw new Error('The local note changed during sync.');
      files.delete(p);
    },
    conflict: async (p, c) => { copies.set(p, c); },
  };
  const checkpoint = async () => { persisted = JSON.stringify(state); };
  const restart = () => { state = JSON.parse(persisted); };
  return {
    local,
    files,
    copies,
    get state() { return state; },
    checkpoint,
    restart,
  };
}

async function issueWriteToken(h: Awaited<ReturnType<typeof harness>>): Promise<string> {
  const reg = await h.call('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Commuter Voice Client',
      redirect_uris: ['https://client.example/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const client = await reg.json() as { client_id: string };
  const verifier = Array.from(randomBytes(48), b => b.toString(16).padStart(2, '0')).join('');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: 'https://client.example/callback',
    response_type: 'code',
    scope: 'notes:read notes:write offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: ORIGIN + '/mcp',
    state: 'commute-1',
  });
  const consent = await h.call('/authorize?' + query);
  const html = await consent.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)![1];
  const cookie = consent.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
  const form = new URLSearchParams({ handle, decision: 'approve', password: PASSWORD, write: 'yes' });
  const approved = await h.call('/authorize', {
    method: 'POST',
    headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
  });
  const redirect = new URL(approved.headers.get('Location')!);
  const tokenRes = await h.call('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      redirect_uri: 'https://client.example/callback',
      code: redirect.searchParams.get('code')!,
      code_verifier: verifier,
      resource: ORIGIN + '/mcp',
    }).toString(),
  });
  const tokenJson = await tokenRes.json() as { access_token: string };
  return tokenJson.access_token;
}

describe('resilience and commuter simulation suite (local Miniflare)', () => {
  it('handles concurrent write storms on the same note with exactly one winner and zero corruption', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      const base = await vault.operate({ id: 'storm-base-op-000001', path: 'Storm.md', kind: 'write', expected: null, content: 'v0' });

      const racers = Array.from({ length: 12 }, (_, i) =>
        vault.operate({
          id: `storm-race-op-${String(i).padStart(6, '0')}`,
          path: 'Storm.md',
          kind: 'write',
          expected: base.sha,
          content: `winner-${i}`,
        })
      );
      const results = await Promise.allSettled(racers);
      const winners = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<R2Vault['operate']>>> => r.status === 'fulfilled');
      const losers = results.filter(r => r.status === 'rejected');

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(11);

      const live = await vault.read('Storm.md');
      expect(live.sha).toBe(winners[0].value.sha);
      expect((await vault.history('Storm.md')).versions).toHaveLength(2);

      const followUpId = 'storm-followup-00001';
      await vault.operate({
        id: followUpId,
        path: 'Storm.md',
        kind: 'append',
        expected: live.sha,
        content: '\nrecovered',
      });
      expect((await vault.read('Storm.md')).content).toBe(`${live.content}\nrecovered`);
      expect((await vault.history('Storm.md')).versions).toHaveLength(3);
      expect((await vault.operationStatus(followUpId)).delivery).toBe('pending');
    } finally {
      await h.close();
    }
  });

  it('merges simultaneous writes across different notes without false 409 manifest collisions', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      // Simulate laptop syncing 3 notes, phone syncing 2 notes, and AI writing 2 notes simultaneously.
      const tasks = [
        vault.write('Laptop/Note1.md', 'laptop 1', null),
        vault.write('Laptop/Note2.md', 'laptop 2', null),
        vault.write('Laptop/Note3.md', 'laptop 3', null),
        vault.write('Phone/BusNote1.md', 'phone 1', null),
        vault.write('Phone/BusNote2.md', 'phone 2', null),
        vault.operate({ id: 'voice-dictation-0001', path: 'Voice/Idea1.md', kind: 'write', expected: null, content: 'voice 1' }),
        vault.operate({ id: 'voice-dictation-0002', path: 'Voice/Idea2.md', kind: 'write', expected: null, content: 'voice 2' }),
      ];
      const settled = await Promise.all(tasks);
      expect(settled).toHaveLength(7);

      const listed = await vault.list();
      expect(listed.notes.map(n => n.path).sort()).toEqual([
        'Laptop/Note1.md',
        'Laptop/Note2.md',
        'Laptop/Note3.md',
        'Phone/BusNote1.md',
        'Phone/BusNote2.md',
        'Voice/Idea1.md',
        'Voice/Idea2.md',
      ]);
      expect((await vault.deliveryQueue()).deliveries).toHaveLength(2);
    } finally {
      await h.close();
    }
  });

  it('survives a voice-dictation session over a dropping bus connection (NFD Unicode, lost responses, stale SHA recovery)', async () => {
    const h = await harness('r2');
    try {
      const access = await issueWriteToken(h);
      const mcp = async (name: string, args: Record<string, unknown>) => {
        const res = await h.call('/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${access}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
        const body = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
        return body.result;
      };

      // 1. iOS/macOS voice dictation sends decomposed NFD filename ("Cafe\u0301 bus notes.md").
      const nfdPath = 'Inbox/Cafe\u0301 bus notes.md';
      const nfcPath = nfdPath.normalize('NFC');
      const u1 = await mcp('write_note', {
        path: nfdPath,
        content: '# Bus thoughts\n- Check Q1 hiring budget',
        expected_sha: null,
        operation_id: 'bus-voice-utterance-01',
      });
      expect(u1.isError).not.toBe(true);
      const r1 = JSON.parse(u1.content[0].text) as { sha: string; path: string };
      expect(r1.path).toBe(nfcPath);

      // 2. Second utterance commits on server, but bus enters dead zone before response reaches phone.
      // Client retries exact same operation_id -> idempotent replay without duplicating dictated paragraph!
      const appendArgs = {
        path: nfdPath,
        content: '\n- Call Sam about the boiler service',
        expected_sha: r1.sha,
        operation_id: 'bus-voice-utterance-02',
      };
      const u2First = JSON.parse((await mcp('append_note', appendArgs)).content[0].text) as { sha: string };
      const u2Retry = JSON.parse((await mcp('append_note', appendArgs)).content[0].text) as { sha: string; replayed?: boolean };
      expect(u2Retry.sha).toBe(u2First.sha);
      expect(u2Retry.replayed).toBe(true);

      // 3. Third utterance mistakenly uses stale r1.sha -> server rejects cleanly with get_note guidance.
      const staleAttempt = await mcp('append_note', {
        path: nfcPath,
        content: '\n- Pick up parcels before 6pm',
        expected_sha: r1.sha,
        operation_id: 'bus-voice-utterance-03',
      });
      expect(staleAttempt.isError).toBe(true);
      expect(staleAttempt.content[0].text).toContain('get_note');

      // Client refreshes via get_note and retries with a fresh operation_id -> succeeds cleanly.
      const fresh = JSON.parse((await mcp('get_note', { path: nfcPath })).content[0].text) as { sha: string; text: string };
      expect(fresh.sha).toBe(u2First.sha);
      const u3Recovered = await mcp('append_note', {
        path: nfcPath,
        content: '\n- Pick up parcels before 6pm',
        expected_sha: fresh.sha,
        operation_id: 'bus-voice-utterance-03b',
      });
      expect(u3Recovered.isError).not.toBe(true);

      const finalNote = JSON.parse((await mcp('get_note', { path: nfcPath })).content[0].text) as { text: string };
      expect(finalNote.text).toBe(
        '# Bus thoughts\n- Check Q1 hiring budget\n- Call Sam about the boiler service\n- Pick up parcels before 6pm'
      );
    } finally {
      await h.close();
    }
  });

  it('treats tunnel signal drops and mid-download typing as transient retries without creating fake conflicts or poisoning receipts', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      const baseRemote = makeRemote(vault);
      const phone = makeClient();

      // Seed 2 synced notes + 1 AI write waiting for delivery.
      await vault.write('OldName.md', 'precious source', null);
      const shared = await vault.write('Shared.md', 'v1', null);
      await syncVault(phone.local, baseRemote, phone.state, phone.checkpoint);

      const aiOp = await vault.operate({
        id: 'tunnel-ai-op-0000001',
        path: 'Shared.md',
        kind: 'append',
        expected: shared.sha,
        content: '\nAI update while in tunnel',
      });

      // On the bus: Kurush creates 3 voice notes locally and renames OldName.md -> NewName.md.
      phone.files.set('Bus1.md', 'thought 1');
      phone.files.set('Bus2.md', 'thought 2');
      phone.files.set('Bus3.md', 'thought 3');
      phone.files.delete('OldName.md');
      phone.state.deleted.push('OldName.md');
      phone.files.set('NewName.md', 'precious source');

      // Signal drops right after 1st upload (503 / captive Wi-Fi 502 / offline).
      let uploads = 0;
      let dropReads = true;
      const tunnelRemote: RemoteVault = {
        ...baseRemote,
        read: async p => {
          if (dropReads) throw new HttpError(502, 'Wi-Fi sign-in page intercepted the connection.');
          return baseRemote.read(p);
        },
        write: async (p, c, s) => {
          uploads++;
          if (uploads > 1) throw new HttpError(503, 'Tunnel signal lost');
          return baseRemote.write(p, c, s);
        },
      };

      const tunnelRun = await syncVault(phone.local, tunnelRemote, phone.state, phone.checkpoint);
      expect(tunnelRun.pushed).toBe(1);
      // Critical UX & safety invariants:
      // 1. ZERO fake user-facing conflicts recorded in state.conflicts!
      expect(tunnelRun.conflicts).toEqual([]);
      expect(Object.keys(phone.state.conflicts)).toEqual([]);
      expect(tunnelRun.transient.length).toBeGreaterThanOrEqual(4);
      // 2. Rename source OldName.md was NOT deleted in R2 because NewName.md failed to upload!
      expect((await vault.read('OldName.md')).content).toBe('precious source');
      // 3. Failed download of Shared.md does NOT send a poisoned 'conflict' receipt to R2!
      const deliveryItem = (await vault.deliveryQueue()).deliveries.find(d => d.id === 'tunnel-ai-op-0000001')!;
      expect(await deliveryReceipt(phone.local, phone.state, deliveryItem)).toBeNull();
      expect(deliveryItem.sha).toBe(aiOp.sha);

      // Bus exits tunnel -> automatic 'online' retry runs and everything converges silently!
      dropReads = false;
      uploads = -100;
      const clearRun = await syncVault(phone.local, tunnelRemote, phone.state, phone.checkpoint);
      expect(clearRun.conflicts).toEqual([]);
      expect(clearRun.transient).toEqual([]);
      expect(phone.files.get('Shared.md')).toBe('v1\nAI update while in tunnel');
      expect(await deliveryReceipt(phone.local, phone.state, deliveryItem)).toBe('applied');
      expect((await vault.list()).notes.map(n => n.path).sort()).toEqual([
        'Bus1.md',
        'Bus2.md',
        'Bus3.md',
        'NewName.md',
        'Shared.md',
      ]);

      // Verify error classification helper distinguishes permanent 4xx from transient 5xx/429/network.
      expect(isConflictError(new HttpError(409, 'conflict'))).toBe(true);
      expect(isConflictError(new HttpError(413, 'too big'))).toBe(true);
      expect(isConflictError(new HttpError(429, 'rate limit'))).toBe(false);
      expect(isConflictError(new HttpError(502, 'captive wifi'))).toBe(false);
      expect(isConflictError(new HttpError(503, 'offline'))).toBe(false);
      expect(isConflictError(new Error('TypeError: Failed to fetch'))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('handles case-only renames in both directions (alpha->Alpha and Alpha->alpha) without ghost conflicts', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      const remote = makeRemote(vault);
      const mac = makeClient();
      const ios = makeClient();

      await vault.write('Alpha.md', 'initial body', null);
      await syncVault(mac.local, remote, mac.state, mac.checkpoint);
      await syncVault(ios.local, remote, ios.state, ios.checkpoint);

      // Uppercase -> lowercase rename on macOS (old name sorts BEFORE new name in ASCII).
      mac.files.delete('Alpha.md');
      mac.state.deleted.push('Alpha.md');
      mac.files.set('alpha.md', 'renamed to lower');
      const r1 = await syncVault(mac.local, remote, mac.state, mac.checkpoint);
      expect(r1.conflicts).toEqual([]);
      expect(r1.transient).toEqual([]);
      expect(Object.keys(mac.state.conflicts)).toEqual([]);
      expect((await vault.list()).notes.map(n => n.path)).toEqual(['alpha.md']);

      const r1Ios = await syncVault(ios.local, remote, ios.state, ios.checkpoint);
      expect(r1Ios.conflicts).toEqual([]);
      expect([...ios.files.keys()]).toEqual(['alpha.md']);
      expect(ios.files.get('alpha.md')).toBe('renamed to lower');

      // Lowercase -> uppercase rename on iOS.
      ios.files.delete('alpha.md');
      ios.state.deleted.push('alpha.md');
      ios.files.set('Alpha.md', 'renamed back to upper');
      const r2 = await syncVault(ios.local, remote, ios.state, ios.checkpoint);
      expect(r2.conflicts).toEqual([]);
      expect((await vault.list()).notes.map(n => n.path)).toEqual(['Alpha.md']);

      const r2Mac = await syncVault(mac.local, remote, mac.state, mac.checkpoint);
      expect(r2Mac.conflicts).toEqual([]);
      expect([...mac.files.keys()]).toEqual(['Alpha.md']);
      expect(mac.files.get('Alpha.md')).toBe('renamed back to upper');
    } finally {
      await h.close();
    }
  });

  it('preserves both copies when a case-only rename collides with an offline cloud edit', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      const remote = makeRemote(vault);
      const mac = makeClient();

      const v1 = await vault.write('alpha.md', 'base', null);
      await syncVault(mac.local, remote, mac.state, mac.checkpoint);

      await vault.write('alpha.md', 'cloud edit', v1.sha);
      mac.files.delete('alpha.md');
      mac.state.deleted.push('alpha.md');
      mac.files.set('Alpha.md', 'local renamed edit');

      const res = await syncVault(mac.local, remote, mac.state, mac.checkpoint);
      expect(res.conflicts.length).toBeGreaterThan(0);
      expect(mac.files.get('Alpha.md')).toBe('local renamed edit');
      expect(mac.copies.get('alpha.md')).toBe('cloud edit');
      expect((await vault.read('alpha.md')).content).toBe('cloud edit');
    } finally {
      await h.close();
    }
  });

  it('survives 3-device commute handoff (home Mac -> bus iPhone -> office Mac) with restarts and conflict receipts', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      const remote = makeRemote(vault);
      const homeMac = makeClient();
      const busPhone = makeClient();
      const officeMac = makeClient();

      const base = await vault.write('Shared.md', 'line 1', null);
      for (const dev of [homeMac, busPhone, officeMac]) {
        await syncVault(dev.local, remote, dev.state, dev.checkpoint);
      }

      const opId = 'multi-dev-op-0000001';
      const op = await vault.operate({
        id: opId,
        path: 'Shared.md',
        kind: 'append',
        expected: base.sha,
        content: '\nAI line',
      });
      busPhone.files.set('Shared.md', 'line 1\niOS offline edit');
      officeMac.files.delete('Shared.md');
      officeMac.state.deleted.push('Shared.md');
      await officeMac.checkpoint();

      // Simulate Obsidian killed by iOS memory pressure / laptop lid close before reconnect.
      busPhone.restart();
      officeMac.restart();

      await syncVault(homeMac.local, remote, homeMac.state, homeMac.checkpoint);
      await syncVault(busPhone.local, remote, busPhone.state, busPhone.checkpoint);
      await syncVault(officeMac.local, remote, officeMac.state, officeMac.checkpoint);

      const item = (await vault.deliveryQueue()).deliveries.find(d => d.id === opId)!;
      expect(await deliveryReceipt(homeMac.local, homeMac.state, item)).toBe('applied');
      expect(await deliveryReceipt(busPhone.local, busPhone.state, item)).toBe('conflict');
      expect(await deliveryReceipt(officeMac.local, officeMac.state, item)).toBe('conflict');
      expect(officeMac.copies.get('Shared.md')).toBe('line 1\nAI line');

      expect((await vault.operationStatus(opId)).delivery).toBe('pending');

      await vault.acknowledge(opId, 'device-mac-000000001', op.sha, 'applied');
      expect((await vault.operationStatus(opId)).delivery).toBe('acknowledged');

      await vault.acknowledge(opId, 'device-ios-000000002', op.sha, 'conflict');
      await vault.acknowledge(opId, 'device-off-000000003', op.sha, 'conflict');
      const conflicted = await vault.operationStatus(opId);
      expect(conflicted.delivery).toBe('conflict');
      expect(conflicted.conflict_devices.sort()).toEqual(['device-ios-000000002', 'device-off-000000003']);

      await vault.acknowledge(opId, 'device-ios-000000002', op.sha, 'applied');
      expect((await vault.operationStatus(opId)).delivery).toBe('conflict');

      await vault.acknowledge(opId, 'device-off-000000003', op.sha, 'applied');
      const finalStatus = await vault.operationStatus(opId);
      expect(finalStatus.delivery).toBe('acknowledged');
      expect(finalStatus.conflict_devices).toEqual([]);
      expect(finalStatus.applied_devices).toHaveLength(3);
    } finally {
      await h.close();
    }
  });

  it('archives operations across multiple batches while preserving idempotency and active heads', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env, 5);
      let prevSha: string | null = null;
      const opIds: string[] = [];

      await vault.operate({ id: 'keep-active-note-001', path: 'ActiveA.md', kind: 'write', expected: null, content: 'A' });
      await vault.operate({ id: 'keep-active-note-002', path: 'ActiveB.md', kind: 'write', expected: null, content: 'B' });

      for (let i = 0; i < 15; i++) {
        const id = `churn-op-${String(i).padStart(10, '0')}`;
        opIds.push(id);
        const res = await vault.operate({ id, path: 'Churn.md', kind: 'write', expected: prevSha, content: `rev-${i}` });
        prevSha = res.sha;
      }

      const queue = (await vault.deliveryQueue(0, 50)).deliveries.map(d => d.id);
      expect(queue).toContain('keep-active-note-001');
      expect(queue).toContain('keep-active-note-002');
      expect(queue).toContain(opIds[opIds.length - 1]);
      expect(queue).not.toContain(opIds[0]);

      const replay0 = await vault.operate({ id: opIds[0], path: 'Churn.md', kind: 'write', expected: null, content: 'rev-0' });
      expect((replay0 as { replayed?: boolean }).replayed).toBe(true);
      await expect(
        vault.operate({ id: opIds[0], path: 'Churn.md', kind: 'write', expected: null, content: 'evil' })
      ).rejects.toThrow('already used');

      const st0 = await vault.operationStatus(opIds[0]);
      expect(st0.archived).toBe(true);
      expect(st0.delivery).toBe('superseded');
    } finally {
      await h.close();
    }
  });

  it('fails closed on corrupted R2 revision integrity, oversized appends, and degrades search cleanly when vectors fail', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      const created = await vault.operate({
        id: 'integrity-create-001',
        path: 'Guard.md',
        kind: 'write',
        expected: null,
        content: '# Guard\nCobalt lighthouse beacon.',
      });

      const huge = 'x'.repeat(MAX_NOTE_BYTES);
      await expect(
        vault.operate({ id: 'oversized-append-001', path: 'Guard.md', kind: 'append', expected: created.sha, content: huge })
      ).rejects.toThrow();
      expect((await vault.read('Guard.md')).sha).toBe(created.sha);

      expect((await h.sync()).complete).toBe(true);
      const brokenEnv = {
        ...h.bindings,
        VECTORIZE: {
          query: async () => { throw new Error('Simulated Vectorize outage'); },
          upsert: async () => {},
          deleteByIds: async () => {},
        },
      } as unknown as Env;
      const degraded = await searchNotes(brokenEnv, { query: 'cobalt lighthouse', limit: 5 });
      expect(degraded.semantic).toBe('unavailable');
      expect(degraded.results.map(r => r.id)).toContain('Guard.md');

      const r2 = h.bindings.VAULT_R2 as R2Bucket;
      await r2.put(
        `vault/revisions/${created.sha}.json`,
        JSON.stringify({ path: 'Guard.md', content: 'tampered', previous: null, at: new Date().toISOString() })
      );
      await expect(vault.read('Guard.md')).rejects.toThrow('integrity check');
    } finally {
      await h.close();
    }
  });

  it('converges multi-batch mirror indexing (>8 notes) across repeated passes without losing notes', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      for (let i = 0; i < 12; i++) {
        await vault.write(`Batch/Note-${String(i).padStart(2, '0')}.md`, `# Note ${i}\nUnique token zebra${i}.`, null);
      }

      const pass1 = await h.sync();
      expect(pass1.processed).toBe(8);
      expect(pass1.remaining).toBe(4);
      expect(pass1.continue).toBe(true);
      expect(pass1.complete).toBe(false);

      const pass2 = await h.sync();
      expect(pass2.processed).toBe(4);
      expect(pass2.remaining).toBe(0);
      expect(pass2.continue).toBe(false);
      expect(pass2.complete).toBe(true);

      const res = await (await h.api('/api/search', 'POST', { query: 'zebra11' })).json() as { results: { id: string }[] };
      expect(res.results[0]?.id).toBe('Batch/Note-11.md');
    } finally {
      await h.close();
    }
  });
});
