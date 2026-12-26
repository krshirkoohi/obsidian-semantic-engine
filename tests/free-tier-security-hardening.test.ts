import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { harness, ORIGIN, PASSWORD } from './helpers';
import { classifyQuotaError, FREE_TIER_GUARDRAILS, nextUtcResetMs, VECTORIZE_FREE_MAX_CHUNKS } from '../src/shared-updates';
import { vaultDoName } from '../src/worker/vault-do';

async function issueOAuthTokens(h: Awaited<ReturnType<typeof harness>>) {
  const reg = await h.call('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
    body: JSON.stringify({
      client_name: 'Revocation test client',
      redirect_uris: ['https://client.example/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  expect(reg.status).toBe(201);
  const client = (await reg.json()) as { client_id: string };
  const verifier = Array.from(randomBytes(48), b => b.toString(16).padStart(2, '0')).join('');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: 'https://client.example/callback',
    response_type: 'code',
    scope: 'notes:read offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: ORIGIN + '/mcp',
    state: 'revoke-state',
  });
  const consent = await h.call('/authorize?' + query);
  const html = await consent.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  const cookie = consent.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
  const approved = await h.call('/authorize', {
    method: 'POST',
    headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '198.51.100.10' },
    body: new URLSearchParams({ handle: handle!, decision: 'approve', password: PASSWORD }).toString(),
    redirect: 'manual',
  });
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get('Location')!).searchParams.get('code')!;
  const tokRes = await h.call('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '198.51.100.10' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      redirect_uri: 'https://client.example/callback',
      code,
      code_verifier: verifier,
      resource: ORIGIN + '/mcp',
    }).toString(),
  });
  expect(tokRes.status).toBe(200);
  const tokens = (await tokRes.json()) as { access_token: string; refresh_token: string };
  return { client, ...tokens };
}

async function loginSetup(h: Awaited<ReturnType<typeof harness>>) {
  const login = await h.call('/setup/login', {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '198.51.100.11' },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
    redirect: 'manual',
  });
  expect(login.status).toBe(302);
  return login.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
}

describe('Free-tier quota deferral, backup retention, Vectorize guardrails, OAuth revocation and rate-limit hardening', () => {
  it('classifies daily quota vs rate-limit errors accurately and computes next UTC reset', () => {
    expect(classifyQuotaError(new Error('D1_ERROR: exceeded daily write quota (code 7500)'))).toBe('daily_quota');
    expect(classifyQuotaError(new Error('Workers AI daily Neurons quota exceeded'))).toBe('daily_quota');
    expect(classifyQuotaError(new Error('HTTP 429 Too Many Requests'))).toBe('rate_limit');
    expect(classifyQuotaError(new Error('Invalid YAML frontmatter'))).toBeNull();
    expect(classifyQuotaError(new Error('simulated provider outage'))).toBeNull();

    const sample = Date.UTC(2026, 11, 26, 15, 30, 0);
    expect(nextUtcResetMs(sample, 120_000)).toBe(Date.UTC(2026, 11, 27, 0, 2, 0));
    expect(FREE_TIER_GUARDRAILS.some(g => g.id === 'vectorize' && g.freeLimit.includes('13,020'))).toBe(true);
    expect(VECTORIZE_FREE_MAX_CHUNKS).toBe(13020);
  });

  it('defers indexing without dead-lettering on Workers AI quota exhaustion and stops batch retries immediately', async () => {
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

      // Enable Workers AI daily Neurons exhaustion before queueing 3 notes into the DO outbox
      await (h.bindings.AI as any).setFailure('quota');
      let idx = 0;
      for (const name of ['QuotaOne.md', 'QuotaTwo.md', 'QuotaThree.md']) {
        idx++;
        const res = await callDo('/mutate', 'POST', {
          op_id: `quota-defer-test-0000${idx}`,
          kind: 'write',
          path: name,
          expected_sha: null,
          content: `# ${name}\nBody content.`,
        });
        expect(res.status).toBe(200);
      }

      const report = await h.sync();
      expect(report.processed).toBe(0);
      expect(report.failed_this_batch).toBe(1); // Broke immediately after first quota error!
      expect(report.quota_deferred).toBe(true);
      expect(report.deferred_count).toBeGreaterThanOrEqual(1);
      expect(report.dead_letter_count).toBe(0);
      expect(report.continue).toBe(false); // Does not spin 30s alarms during quota outage!
      expect(report.next_retry_at).toBeTruthy();

      // Confirm DO stats show zero dead letters and deferred item did NOT burn dead-letter attempts
      const stats = (await callDo('/stats')).data;
      expect(stats.dead_letter_count).toBe(0);
      expect(stats.outbox_deferred).toBe(1);
      expect(stats.outbox_pending).toBe(3);

      // Diagnostics surfaces Vectorize chunk usage and quota_deferred without leaking note titles
      const cookie = await loginSetup(h);
      const diagRes = await h.call('/setup/diagnostics', { headers: { Cookie: cookie } });
      expect(diagRes.status).toBe(200);
      const diagText = await diagRes.text();
      const diag = JSON.parse(diagText) as any;
      expect(diag.quota_deferred).toBe(true);
      expect(diag.vectorize_free_chunk_limit).toBe(13020);
      expect(typeof diag.active_chunk_count).toBe('number');
      expect(typeof diag.vectorize_usage_pct).toBe('number');
      expect(diagText).not.toContain('QuotaOne');

      await (h.bindings.AI as any).setFailure(false);
    } finally {
      await h.close();
    }
  });

  it('prunes old R2 daily backup snapshots beyond retention limit and compacts expired operations', async () => {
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
        return (await res.json()) as any;
      };

      const baseMs = Date.UTC(2026, 11, 1, 12, 0, 0);
      for (let day = 1; day <= 5; day++) {
        await callDo('/mutate', 'POST', {
          op_id: `backup-retention-op-000${day}`,
          kind: 'write',
          path: `Day-${day}.md`,
          expected_sha: null,
          content: `# Day ${day}\nBackup test.`,
        });
        const m = await callDo('/maintenance', 'POST', { now_ms: baseMs + day * 25 * 3600_000, retain_backups: 2 });
        expect(m.ran_backup).toBe(true);
      }

      const bucket = h.bindings.VAULT_R2 as R2Bucket;
      const remainingBackups = await bucket.list({ prefix: 'tenants/default/vaults/default/backups/snapshot-' });
      expect(remainingBackups.objects).toHaveLength(2);

      // Compact with a clock +45 days ahead -> prunes expired operations alongside journal
      await callDo('/cursor', 'POST', { device_id: 'device-compact-00001', ack_seq: 5 });
      const compacted = await callDo('/compact', 'POST', {
        retain_days: 30,
        retain_events: 1,
        now_ms: Date.now() + 45 * 86400 * 1000,
      });
      expect(compacted.compacted).toBe(4);
      expect(compacted.pruned_operations).toBe(4);
      const stats = await callDo('/stats');
      expect(stats.operations_count).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('lists and revokes OAuth grants via /setup, immediately invalidating both access and refresh tokens', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const oauth = await issueOAuthTokens(h);
      const mcpCall = (tok: string) =>
        h.call('/mcp', {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        });

      // Token works before revocation
      expect((await mcpCall(oauth.access_token)).status).toBe(200);

      const cookie = await loginSetup(h);
      // Missing Origin header on POST /setup/revoke-oauth is rejected (CSRF protection)
      const noOrigin = await h.call('/setup/revoke-oauth', {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
      });
      expect(noOrigin.status).toBe(403);

      // List active grants
      const listRes = await h.call('/setup/oauth-grants', { headers: { Cookie: cookie } });
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { count: number; grants: { id: string }[] };
      expect(listed.count).toBe(1);

      // Revoke all OAuth grants via /setup
      const revokeRes = await h.call('/setup/revoke-oauth', {
        method: 'POST',
        headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ all: true }),
      });
      expect(revokeRes.status).toBe(200);
      const revoked = (await revokeRes.json()) as { revoked: boolean; revoked_grants: number; revoked_tokens: number };
      expect(revoked.revoked).toBe(true);
      expect(revoked.revoked_grants).toBeGreaterThanOrEqual(1);
      expect(revoked.revoked_tokens).toBeGreaterThanOrEqual(1);

      // Existing access token is immediately rejected with 401
      expect((await mcpCall(oauth.access_token)).status).toBe(401);

      // Existing refresh token can no longer mint a new access token
      const refreshRes = await h.call('/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '198.51.100.12' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: oauth.refresh_token,
          client_id: oauth.client.client_id,
          resource: ORIGIN + '/mcp',
        }).toString(),
      });
      expect(refreshRes.status).toBe(400);

      // Setup session itself remains intact after OAuth revocation
      const stillAuthed = await h.call('/setup/oauth-grants', { headers: { Cookie: cookie } });
      expect(stillAuthed.status).toBe(200);
      expect(((await stillAuthed.json()) as { count: number }).count).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('rate-limits failed /api/* and /support/diagnostics auth floods and blocks repeat flood calls in memory without extra D1 writes', async () => {
    const h = await harness('r2', { VAULT_ENGINE: 'do' });
    try {
      const ip = '203.0.113.99';
      let lastStatus = 0;
      for (let i = 0; i < 31; i++) {
        const r = await h.call('/api/notes', { headers: { Authorization: 'Bearer invalid-token', 'CF-Connecting-IP': ip } });
        lastStatus = r.status;
      }
      expect(lastStatus).toBe(429);

      // Snapshot current D1 rate_limits count, then send 10 more flood requests -> must stay blocked in memory with ZERO extra D1 writes!
      const beforeRows = await h.db.prepare('SELECT SUM(count) AS total FROM rate_limits').first<{ total: number }>();
      for (let i = 0; i < 10; i++) {
        const r = await h.call('/api/notes', { headers: { Authorization: 'Bearer invalid-token', 'CF-Connecting-IP': ip } });
        expect(r.status).toBe(429);
      }
      const afterRows = await h.db.prepare('SELECT SUM(count) AS total FROM rate_limits').first<{ total: number }>();
      expect(afterRows?.total).toBe(beforeRows?.total);

      // /support/diagnostics also rate-limits invalid tokens
      const supIp = '203.0.113.100';
      let supStatus = 0;
      for (let i = 0; i < 21; i++) {
        const r = await h.call('/support/diagnostics', { headers: { Authorization: 'Bearer ' + 'x'.repeat(48), 'CF-Connecting-IP': supIp } });
        supStatus = r.status;
      }
      expect(supStatus).toBe(429);
    } finally {
      await h.close();
    }
  });
});
