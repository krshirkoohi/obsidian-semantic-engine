import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { harness, ORIGIN, PASSWORD } from './helpers';
import { R2Vault } from '../src/worker/r2';
import { searchNotes } from '../src/worker/search';
import type { Env } from '../src/worker/types';

async function issueReadToken(h: Awaited<ReturnType<typeof harness>>): Promise<string> {
  const reg = await h.call('/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Search Mode Test Client',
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
    scope: 'notes:read offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: ORIGIN + '/mcp',
    state: 'mode-test',
  });
  const consent = await h.call('/authorize?' + query);
  const html = await consent.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)![1];
  const cookie = consent.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
  const approved = await h.call('/authorize', {
    method: 'POST',
    headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ handle, decision: 'approve', password: PASSWORD }).toString(),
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
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

describe('configurable retrieval modes and search diagnostics', () => {
  it('supports hybrid (default), semantic and keyword modes over MCP with complete diagnostics', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      await vault.write('Days/2025-10-04.md', '---\ntags: [food]\ndate: 2025-10-04\n---\n# Supper\nLemon chicken dinner recipe.', null);
      await vault.write('Tech/OAuth.md', '---\ntags: [work]\ndate: 2026-03-14\n---\n# OAuth\nRFC-7636 PKCE verifier notes.', null);
      expect((await h.sync()).complete).toBe(true);

      const access = await issueReadToken(h);
      const mcpSearch = async (args: Record<string, unknown>) => {
        const res = await h.call('/mcp', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${access}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: args } }),
        });
        const body = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
        expect(body.result.isError).not.toBe(true);
        return JSON.parse(body.result.content[0].text);
      };

      // 1. Default mode omits `mode` -> hybrid (backwards compatible).
      const def = await mcpSearch({ query: 'evening meal' });
      expect(def.diagnostics.requested_mode).toBe('hybrid');
      expect(def.diagnostics.executed_mode).toBe('hybrid');
      expect(def.diagnostics.total_time_ms).toBeGreaterThanOrEqual(0);
      expect(def.diagnostics.method_timings_ms.keyword).not.toBeNull();
      expect(def.diagnostics.method_timings_ms.semantic).not.toBeNull();
      expect(def.results[0].id).toBe('Days/2025-10-04.md');
      expect(def.results[0].rank).toBe(1);
      expect(def.results[0].combined_score).toBe(def.results[0].score);
      expect(def.results[0].semantic_score).toBeTypeOf('number');
      expect(def.results[0].semantic_rank).toBe(1);
      expect(def.results[0].matched_by).toContain('semantic');

      // 2. Exclusive `semantic` mode: never runs keyword FTS.
      const sem = await mcpSearch({ query: 'evening meal', mode: 'semantic' });
      expect(sem.diagnostics.requested_mode).toBe('semantic');
      expect(sem.diagnostics.executed_mode).toBe('semantic');
      expect(sem.diagnostics.method_status.keyword).toBe('skipped');
      expect(sem.diagnostics.method_timings_ms.keyword).toBeNull();
      expect(sem.diagnostics.candidates_before_fusion.keyword).toBe(0);
      expect(sem.results[0].id).toBe('Days/2025-10-04.md');
      expect(sem.results[0].matched_by).toEqual(['semantic']);
      expect(sem.results[0].keyword_rank).toBeNull();
      expect(sem.results[0].keyword_score).toBeNull();
      expect(sem.results[0].semantic_score).toBeGreaterThan(0);

      // 3. Exclusive `keyword` mode: never runs embeddings or Vectorize.
      const kw = await mcpSearch({ query: 'RFC-7636 PKCE', mode: 'keyword' });
      expect(kw.diagnostics.requested_mode).toBe('keyword');
      expect(kw.diagnostics.executed_mode).toBe('keyword');
      expect(kw.semantic).toBe('skipped');
      expect(kw.diagnostics.method_status.semantic).toBe('skipped');
      expect(kw.diagnostics.method_timings_ms.semantic).toBeNull();
      expect(kw.diagnostics.candidates_before_fusion.semantic).toBe(0);
      expect(kw.results[0].id).toBe('Tech/OAuth.md');
      expect(kw.results[0].matched_by).toEqual(['keyword']);
      expect(kw.results[0].keyword_rank).toBe(1);
      expect(kw.results[0].keyword_score).toBeTypeOf('number');
      expect(kw.results[0].semantic_rank).toBeNull();
      expect(kw.results[0].semantic_score).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('never silently falls back in exclusive modes and distinguishes unavailable vs zero matching results', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      await vault.write('Days/2025-10-04.md', '---\ndate: 2025-10-04\n---\n# Supper\nLemon chicken dinner.', null);
      expect((await h.sync()).complete).toBe(true);

      // Spy on AI & VECTORIZE to prove keyword mode never calls them.
      let aiCalls = 0;
      let vecCalls = 0;
      const spyEnv = {
        ...h.bindings,
        AI: { run: async () => { aiCalls++; throw new Error('should not be called'); } },
        VECTORIZE: { query: async () => { vecCalls++; throw new Error('should not be called'); } },
      } as unknown as Env;

      const kwOnly = await searchNotes(spyEnv, { query: 'lemon chicken', mode: 'keyword' });
      expect(aiCalls).toBe(0);
      expect(vecCalls).toBe(0);
      expect(kwOnly.results).toHaveLength(1);
      expect(kwOnly.diagnostics.method_status.semantic).toBe('skipped');

      // Exclusive semantic mode when AI/Vectorize fails -> returns unavailable + error, NEVER falls back to keyword!
      const brokenSem = await searchNotes(spyEnv, { query: 'lemon chicken', mode: 'semantic' });
      expect(brokenSem.results).toEqual([]);
      expect(brokenSem.semantic).toBe('unavailable');
      expect(brokenSem.diagnostics.requested_mode).toBe('semantic');
      expect(brokenSem.diagnostics.executed_mode).toBe('semantic');
      expect(brokenSem.diagnostics.method_status.semantic).toBe('unavailable');
      expect(brokenSem.diagnostics.method_status.keyword).toBe('skipped');
      expect(brokenSem.diagnostics.fallback_reason).toBeNull();
      expect(brokenSem.diagnostics.retrieval_errors.semantic).toBeTruthy();

      // Hybrid mode when AI/Vectorize fails -> explicit fallback to keyword with reason & error!
      const hybridFallback = await searchNotes(spyEnv, { query: 'lemon chicken', mode: 'hybrid' });
      expect(hybridFallback.results).toHaveLength(1);
      expect(hybridFallback.semantic).toBe('unavailable');
      expect(hybridFallback.diagnostics.requested_mode).toBe('hybrid');
      expect(hybridFallback.diagnostics.executed_mode).toBe('keyword');
      expect(hybridFallback.diagnostics.fallback_reason).toBe('semantic_unavailable_fallback_to_keyword');
      expect(hybridFallback.diagnostics.retrieval_errors.semantic).toBeTruthy();

      // Zero matching results (date filter excludes all notes) vs unavailable:
      const zeroFiltered = await searchNotes(h.bindings as unknown as Env, {
        query: 'lemon chicken',
        mode: 'semantic',
        date_from: '2020-01-01',
        date_to: '2020-01-31',
      });
      expect(zeroFiltered.results).toEqual([]);
      expect(zeroFiltered.semantic).toBe('available');
      expect(zeroFiltered.diagnostics.method_status.semantic).toBe('zero_results');
      expect(zeroFiltered.diagnostics.retrieval_errors).toEqual({});
      expect(zeroFiltered.diagnostics.candidates_before_fusion.semantic).toBeGreaterThan(0);
      expect(zeroFiltered.diagnostics.after_filters_candidates.semantic).toBe(0);
    } finally {
      await h.close();
    }
  });
});
