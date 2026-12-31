import { describe, it, expect } from 'vitest';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { digest, MAX_NOTE_BYTES } from '../src/shared';
import { fetchLatestRelease, formatD1QuotaError, htmlToMarkdown, isNewerVersion, isPlaceholderSecret, parseGitHubRelease, sanitiseImportFilename, validateImportFile } from '../src/shared-updates';
import { applyPluginUpdate, checkLatestPluginRelease, type PluginFsAdapter } from '../src/plugin/updater';
import { deriveResourceNames, ensureSetupClaimSecret, runSafeDeploy } from '../scripts/cf-deploy.mjs';

const FRESH_ORIGIN = 'https://example-notes.workers.dev';
const CLAIM_TOKEN = '7c1e0b9a4d2f68e3b5a90c7d1f4e2b8a6c3d9e0f';

async function freshOneClickHarness(extraBindings: Record<string, string> = {}) {
  await mkdir('dist', { recursive: true });
  await build({
    entryPoints: ['src/worker/index.ts'],
    outfile: 'dist/test-worker.mjs',
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    external: ['cloudflare:workers', 'node:*'],
    conditions: ['workerd', 'worker', 'browser'],
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'engine',
          modules: true,
          scriptPath: 'dist/test-worker.mjs',
          compatibilityDate: '2026-10-01',
          compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
          // Fresh one-click deploy: NO OWNER_PASSWORD, NO SYNC_TOKEN, NO PUBLIC_URL!
          bindings: {
            STORAGE_BACKEND: 'r2',
            VAULT_ENGINE: 'do',
            VAULT_NAME: 'Configured Fresh Vault',
            EXCLUDED_PREFIXES: 'Private\nTemplates',
            ENABLE_CHATGPT_WRITES: 'false',
            UPDATE_CHANNEL: 'stable',
            SETUP_CLAIM_TOKEN: CLAIM_TOKEN,
            ...extraBindings,
          },
          r2Buckets: { VAULT_R2: 'example-vault' },
          d1Databases: { DB: 'example-db' },
          kvNamespaces: { OAUTH_KV: 'example-oauth' },
          durableObjects: { MIRROR: { className: 'MirrorCoordinator', useSQLite: true }, VAULT: { className: 'VaultCoordinator', useSQLite: true } },
          serviceBindings: {
            AI: { name: 'services', entrypoint: 'FakeAI' },
            VECTORIZE: { name: 'services', entrypoint: 'FakeVectors' },
          },
        },
        { name: 'services', modules: true, scriptPath: 'tests/fixtures/services.mjs', compatibilityDate: '2026-10-01' },
      ],
    })
  );
  const db = await mf.getD1Database('DB');
  const schema = await readFile('migrations/0001_initial.sql', 'utf8');
  const schema2 = await readFile('migrations/0002_delta_sync.sql', 'utf8');
  const schema3 = await readFile('migrations/0003_link_lookup_index.sql', 'utf8');
  await db.exec(
    schema
      .replace(/CREATE TRIGGER[\s\S]*?END;/g, s => s.replace(/\n/g, ' '))
      .replace(/CREATE TABLE[\s\S]*?\);/g, s => s.replace(/\n/g, ' '))
  );
  await db.exec(schema2.split('\n').filter(l => l.trim() && !l.trim().startsWith('--')).join('\n'));
  await db.exec(schema3.split('\n').filter(l => l.trim() && !l.trim().startsWith('--')).join('\n'));
  const bindings = await mf.getBindings();
  const call = (path: string, init: RequestInit = {}) => mf.dispatchFetch(FRESH_ORIGIN + path, init as any);
  const sync = async () => {
    const id = (bindings.MIRROR as any).idFromName('vault');
    const result = await (bindings.MIRROR as any).get(id).fetch('https://mirror.internal/sync');
    return result.json();
  };
  return { mf, bindings, call, sync, close: () => mf.dispose() };
}

describe('non-developer onboarding, Apple Notes import, privacy boundary and updates', () => {
  it('completes fresh one-click deploy -> /setup seal -> Apple Notes import -> first semantic answer -> revocable Support Mode', async () => {
    const h = await freshOneClickHarness();
    try {
      // 1. Before sealing: /health reports configured: false, / redirects to /setup, private routes fail closed.
      const h1 = await h.call('/health');
      expect(h1.status).toBe(200);
      expect(await h1.json()).toMatchObject({ configured: false, setup_url: FRESH_ORIGIN + '/setup' });

      const root = await h.call('/', { redirect: 'manual' });
      expect(root.status).toBe(302);
      expect(root.headers.get('Location')).toBe('/setup');
      expect((await h.call('/api/notes')).status).toBe(503);
      expect((await h.call('/mcp')).status).toBe(503);

      // 2. First-run /setup renders seal form, then POST /setup/seal locks credentials privately in KV.
      const setupGet = await h.call('/setup');
      expect(setupGet.status).toBe(200);
      const setupHtml = await setupGet.text();
      expect(setupHtml).toContain('Seal your private vault');
      expect(setupHtml).toContain('value="Configured Fresh Vault"');
      expect(setupHtml).toContain('type="password" id="ownerPassword"');
      expect(setupHtml).toContain('Show password');
      expect(setupHtml).toContain('no fixed 5,000-note cap');

      const ownerPassword = 'vault-private-passphrase-2026-secure-0001';
      const sealForm = new URLSearchParams({ claim_token: CLAIM_TOKEN, vault_name: "Example Vault", owner_password: ownerPassword });
      const sealedRes = await h.call('/setup/seal', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: sealForm.toString(),
        redirect: 'manual',
      });
      expect(sealedRes.status).toBe(302);
      const sessionCookie = sealedRes.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
      expect(sessionCookie).toContain('ose_setup_session=');

      // Cannot re-seal once sealed (unauthenticated -> 401; authenticated -> 404).
      const reseal = await h.call('/setup/seal', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: sealForm.toString(),
      });
      expect(reseal.status).toBe(401);
      const resealAuthed = await h.call('/setup/seal', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, Cookie: sessionCookie, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: sealForm.toString(),
      });
      expect(resealAuthed.status).toBe(404);

      // /health is now configured: true; /api/notes requires device token (401, not 503).
      expect(await (await h.call('/health')).json()).toMatchObject({ configured: true });
      expect((await h.call('/api/notes')).status).toBe(401);

      // 3. Authenticated /setup dashboard renders QR SVG, obsidian:// pairing link, /mcp URL & cost guardrails.
      const dashRes = await h.call('/setup', { headers: { Cookie: sessionCookie } });
      expect(dashRes.status).toBe(200);
      const dashHtml = await dashRes.text();
      expect(dashHtml).toContain('obsidian://semantic-engine-setup?server=');
      expect(dashHtml).toContain('<svg');
      expect(dashHtml).toContain(FRESH_ORIGIN + '/mcp');
      expect(dashHtml).toContain('Cloudflare Free Tier');

      // 4. Import Apple Notes HTML export + Markdown note + oversized file via /setup/import.
      const appleNoteHtml = `
        <html><body>
          <h1>Lisbon Summer Plan</h1>
          <p>Book hotel near <b>Alfama</b> and visit Time Out Market.</p>
          <ul>
            <li><input type="checkbox" checked>Renew passport</li>
            <li><input type="checkbox">Buy travel adaptor</li>
          </ul>
        </body></html>
      `;
      const importRes = await h.call('/setup/import', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: [
            { filename: 'Lisbon Summer Plan.html', content: appleNoteHtml, format: 'html', folder: 'Apple Notes' },
            { filename: 'TooHuge.md', content: 'x'.repeat(MAX_NOTE_BYTES + 100), format: 'md', folder: 'Apple Notes' },
            { filename: 'Boiler Receipt.pdf', content: '%PDF-1.4\nSECRET_PDF_BODY_7741\n%%EOF', format: 'md', folder: 'Apple Notes' },
            { filename: 'Archive.zip', content: 'PK\x03\x04SECRET_ZIP_BODY', format: 'txt', folder: 'Apple Notes' },
            { filename: 'Disguised.md', content: '%PDF-1.4\nSECRET_PDF_BODY_7741\n%%EOF', format: 'md', folder: 'Apple Notes' },
          ],
        }),
      });
      expect(importRes.status).toBe(200);
      const importJson = await importRes.json() as { imported_count: number; imported: string[]; skipped: { filename: string }[] };
      expect(importJson.imported_count).toBe(1);
      expect(importJson.imported).toEqual(['Apple Notes/Lisbon Summer Plan.md']);
      expect(importJson.skipped.map(s => s.filename)).toEqual(['TooHuge.md', 'Boiler Receipt.pdf', 'Archive.zip', 'Disguised.md']);

      // Index imported notes and ask first semantic question right in /setup!
      expect((await h.sync()).complete).toBe(true);
      const searchRes = await h.call('/setup/search', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Lisbon Alfama passport' }),
      });
      expect(searchRes.status).toBe(200);
      const searchData = await searchRes.json() as { results: { id: string; text: string }[] };
      expect(searchData.results[0]?.id).toBe('Apple Notes/Lisbon Summer Plan.md');
      expect(searchData.results[0]?.text).toContain('- [x] Renew passport');

      const secretSearchRes = await h.call('/setup/search', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'SECRET_PDF_BODY_7741' }),
      });
      const secretSearchData = await secretSearchRes.json() as { results: { text: string }[] };
      expect(secretSearchData.results.some(r => r.text.includes('SECRET_PDF_BODY_7741'))).toBe(false);

      // 5. Privacy boundary: Support Mode is OFF by default, opt-in diagnostics contain ZERO note content/titles/paths, and revoke works instantly.
      expect((await h.call('/support/diagnostics')).status).toBe(401);
      const enableSupport = await h.call('/setup/support-mode', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'enable' }),
      });
      const supportGrant = await enableSupport.json() as { active: boolean; bearer_token: string };
      expect(supportGrant.active).toBe(true);

      const diagRes = await h.call('/support/diagnostics', {
        headers: { Authorization: `Bearer ${supportGrant.bearer_token}` },
      });
      expect(diagRes.status).toBe(200);
      const diagText = await diagRes.text();
      const diag = JSON.parse(diagText) as { note_count: number; indexed_notes: number; privacy_notice: string };
      expect(diag.note_count).toBe(1);
      expect(diag.indexed_notes).toBe(1);
      expect(diagText).not.toContain('Lisbon');
      expect(diagText).not.toContain('Alfama');
      expect(diagText).not.toContain('Apple Notes');
      expect(diagText).not.toContain(ownerPassword);

      // Revoke immediately cuts off access.
      await h.call('/setup/support-mode', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, Cookie: sessionCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'revoke' }),
      });
      expect(
        (await h.call('/support/diagnostics', { headers: { Authorization: `Bearer ${supportGrant.bearer_token}` } })).status
      ).toBe(401);
    } finally {
      await h.close();
    }
  });

  it('verifies SHA-256 checksums, backs up, updates and rolls back cleanly on plugin self-update', async () => {
    const newMain = '/* plugin v9.9.0 */';
    const newManifest = JSON.stringify({ id: 'obsidian-semantic-engine', version: '9.9.0' });
    const newStyles = '.semantic-engine { color: green; }';
    const sums = [
      `${await digest(newMain)}  main.js`,
      `${await digest(newManifest)}  manifest.json`,
      `${await digest(newStyles)}  styles.css`,
    ].join('\n');

    const releasePayload = {
      tag_name: '9.9.0',
      name: 'Semantic Engine 9.9.0',
      published_at: '2026-12-25T10:00:00Z',
      html_url: 'https://github.com/krshirkoohi/obsidian-semantic-engine/releases/tag/9.9.0',
      body: '- One-click updates\n- Apple Notes import',
      assets: [
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://dl.example/SHA256SUMS.txt' },
        { name: 'main.js', browser_download_url: 'https://dl.example/main.js' },
        { name: 'manifest.json', browser_download_url: 'https://dl.example/manifest.json' },
        { name: 'styles.css', browser_download_url: 'https://dl.example/styles.css' },
      ],
    };

    const fetcher = async (url: string) => {
      if (url.includes('/releases/latest')) return { status: 200, text: JSON.stringify(releasePayload) };
      if (url.endsWith('SHA256SUMS.txt')) return { status: 200, text: sums };
      if (url.endsWith('main.js')) return { status: 200, text: newMain };
      if (url.endsWith('manifest.json')) return { status: 200, text: newManifest };
      if (url.endsWith('styles.css')) return { status: 200, text: newStyles };
      return { status: 404, text: '' };
    };

    const check = await checkLatestPluginRelease(fetcher);
    expect(check.updateAvailable).toBe(true);
    expect(check.latest?.version).toBe('9.9.0');
    expect(check.latest?.changelog).toContain('Apple Notes import');

    // Happy path with backup creation
    const disk = new Map<string, string>([
      ['p/main.js', 'old-main'],
      ['p/manifest.json', '{"version":"0.3.1"}'],
      ['p/styles.css', 'old-css'],
    ]);
    const dirs = new Set<string>(['p']);
    const fs: PluginFsAdapter = {
      exists: async p => disk.has(p) || dirs.has(p),
      read: async p => disk.get(p)!,
      write: async (p, d) => { disk.set(p, d); },
      mkdir: async p => { dirs.add(p); },
    };

    const applied = await applyPluginUpdate(check.latest!, 'p', fs, fetcher);
    expect(applied.version).toBe('9.9.0');
    expect(disk.get('p/main.js')).toBe(newMain);
    expect(disk.get('p/.backup/main.js')).toBe('old-main');

    // Checksum tamper test: refuses update without touching disk!
    disk.set('p/main.js', 'clean-v0.4.0');
    const tamperedFetcher = async (url: string) =>
      url.endsWith('main.js') ? { status: 200, text: 'TAMPERED' } : fetcher(url);
    await expect(applyPluginUpdate(check.latest!, 'p', fs, tamperedFetcher)).rejects.toThrow('Checksum mismatch');
    expect(disk.get('p/main.js')).toBe('clean-v0.4.0');

    // Mid-write disk failure -> automatic rollback to backed-up files!
    const rollbackDisk = new Map<string, string>([
      ['p/main.js', 'stable-main'],
      ['p/manifest.json', '{"version":"0.3.1"}'],
      ['p/styles.css', 'stable-css'],
    ]);
    const flakyFs: PluginFsAdapter = {
      exists: async p => rollbackDisk.has(p) || dirs.has(p),
      read: async p => rollbackDisk.get(p)!,
      write: async (p, d) => {
        if (p === 'p/styles.css' && d === newStyles) throw new Error('Simulated disk full');
        rollbackDisk.set(p, d);
      },
      mkdir: async p => { dirs.add(p); },
    };
    await expect(applyPluginUpdate(check.latest!, 'p', flakyFs, fetcher)).rejects.toThrow('automatically rolled back');
    expect(rollbackDisk.get('p/main.js')).toBe('stable-main');
    expect(rollbackDisk.get('p/manifest.json')).toBe('{"version":"0.3.1"}');
    expect(rollbackDisk.get('p/styles.css')).toBe('stable-css');
  });

  it('backs up manifest, runs migrations and rolls back Worker automatically when post-deploy /health fails', async () => {
    const calls: string[][] = [];
    const prevId = '11111111-2222-3333-4444-555555555555';
    const makeDeps = (healthOk: boolean) => ({
      runWrangler: (args: string[]) => {
        calls.push(args);
        if (args[0] === 'deployments') return { ok: true, stdout: `Version ID: ${prevId}`, stderr: '' };
        if (args[0] === 'deploy') return { ok: true, stdout: 'Published https://notes-app.demo-acct.workers.dev', stderr: '' };
        return { ok: true, stdout: 'ok', stderr: '' };
      },
      fetchHealth: async () => ({ ok: healthOk, status: healthOk ? 200 : 500 }),
      log: () => {},
    });

    // Successful update path with propagation delay: 3x 502 then 200 -> succeeds without rollback!
    let healthCalls = 0;
    const delayedDeps = {
      ...makeDeps(true),
      sleep: async () => {},
      fetchHealth: async () => {
        healthCalls++;
        return healthCalls < 4 ? { ok: false, status: 502 } : { ok: true, status: 200 };
      },
    };
    const okResult = await runSafeDeploy(delayedDeps, {
      configPath: 'wrangler.jsonc',
      workerName: 'example-notes',
      r2Bucket: 'example-vault',
      vectorizeIndex: 'example-vec',
      maxHealthAttempts: 6,
      retryDelayMs: 0,
    });
    expect(okResult.backedUp).toBe(true);
    expect(okResult.healthOk).toBe(true);
    expect(okResult.healthAttempts).toBe(4);
    expect(okResult.rolledBack).toBe(false);
    expect(calls.some(c => c[0] === 'd1' && c[1] === 'migrations')).toBe(true);
    expect(calls.some(c => c[0] === 'vectorize' && c[1] === 'create')).toBe(true);

    // Failed health check path after full timeout: automatically rolls back to previous version!
    calls.length = 0;
    await expect(
      runSafeDeploy(makeDeps(false), {
        configPath: 'wrangler.jsonc',
        workerName: 'example-notes',
        r2Bucket: 'example-vault',
        vectorizeIndex: 'example-vec',
        maxHealthAttempts: 3,
        retryDelayMs: 0,
      })
    ).rejects.toThrow(`automatically rolled back to ${prevId}`);
    expect(calls.some(c => c[0] === 'rollback' && c[1] === prevId)).toBe(true);

    // D1 Free Tier code 7500 surfaces plain-English guidance.
    const d1LimitDeps = {
      ...makeDeps(true),
      runWrangler: (args: string[]) => {
        if (args[0] === 'd1') return { ok: false, stdout: '', stderr: 'D1_ERROR: daily row write limit exceeded [code: 7500]' };
        return { ok: true, stdout: 'ok', stderr: '' };
      },
    };
    await expect(
      runSafeDeploy(d1LimitDeps, {
        configPath: 'wrangler.jsonc',
        workerName: 'example-notes',
        r2Bucket: 'example-vault',
        vectorizeIndex: 'example-vec',
      })
    ).rejects.toThrow('Workers Paid ($5/month)');

    // Resource names derive cleanly from project name without manual renaming.
    const derived = deriveResourceNames('ose-muse-test', {
      name: 'obsidian-semantic-engine',
      r2_buckets: [{ bucket_name: 'obsidian-semantic-engine-vault' }],
      d1_databases: [{ database_name: 'obsidian-semantic-engine' }],
      vectorize: [{ index_name: 'obsidian-semantic-engine' }],
    });
    expect(derived).toEqual({
      workerName: 'ose-muse-test',
      r2Bucket: 'ose-muse-test-vault',
      d1Database: 'ose-muse-test',
      vectorizeIndex: 'ose-muse-test',
    });
  });

  it('rejects placeholder secrets from deploy forms, generates real random tokens, rotates tokens, updates Support Mode DOM and falls back on GitHub API rate limits', async () => {
    const h = await freshOneClickHarness({
      SYNC_TOKEN: 'replace-with-a-random-secret-at-least-32-characters',
      OWNER_PASSWORD: 'replace-with-a-different-random-secret-at-least-32-characters',
    });
    try {
      expect(isPlaceholderSecret('replace-with-a-random-secret-at-least-32-characters')).toBe(true);
      expect(isPlaceholderSecret('0'.repeat(64))).toBe(true);
      expect(formatD1QuotaError(new Error('D1 error code 7500'))).toContain('Workers Paid ($5/month)');

      // Pre-filled placeholder secrets must NOT mark the Worker as configured!
      expect(await (await h.call('/health')).json()).toMatchObject({ configured: false });

      // Refuses to seal with a placeholder password.
      const badSeal = await h.call('/setup/seal', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          claim_token: CLAIM_TOKEN,
          vault_name: 'Test',
          owner_password: 'replace-with-a-different-random-secret-at-least-32-characters',
        }).toString(),
      });
      expect(badSeal.status).toBe(400);

      // Seal with real random password -> generates real 64-hex SYNC_TOKEN (never placeholder!).
      const realPassword = 'a8f3e9d2c1b4a7f6e5d8c9b2a1f4e7d6c5b8a9f0';
      const sealRes = await h.call('/setup/seal', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ claim_token: CLAIM_TOKEN, vault_name: 'Clean Vault', owner_password: realPassword }).toString(),
        redirect: 'manual',
      });
      expect(sealRes.status).toBe(302);
      const cookie = sealRes.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');

      const dashHtml = await (await h.call('/setup', { headers: { Cookie: cookie } })).text();
      expect(dashHtml).not.toContain('replace-with-a-random-secret');
      // Verify Support Mode UI updates #supportStatus live on enable/revoke without reload.
      expect(dashHtml).toContain("st.innerHTML = '<strong>Support Mode is ACTIVE</strong>");
      expect(dashHtml).toContain("st.innerHTML = 'Support Mode is <strong>OFF</strong> (revoked).'");

      // Rotate device sync token produces a new non-placeholder 64-hex token and QR SVG.
      const rotRes = await h.call('/setup/rotate-token', {
        method: 'POST',
        headers: { Origin: FRESH_ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(rotRes.status).toBe(200);
      const rotJson = await rotRes.json() as { rotated: boolean; sync_token: string; pairing_uri: string; qr_svg: string };
      expect(rotJson.rotated).toBe(true);
      expect(rotJson.sync_token).toMatch(/^[a-f0-9]{64}$/);
      expect(rotJson.pairing_uri).toContain(rotJson.sync_token);
      expect(rotJson.qr_svg).toContain('<svg');

      // Release check falls back from GitHub API 403 rate limit to raw.githubusercontent.com!
      const rawFallback = await fetchLatestRelease('0.3.1', (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.includes('api.github.com')) return new Response('rate limit', { status: 403 });
        if (u.endsWith('manifest.json')) return new Response(JSON.stringify({ version: '0.4.0' }), { status: 200 });
        if (u.endsWith('CHANGELOG.md')) return new Response('# Changelog\n\n## 0.4.0\n- Fresh deploy fix\n', { status: 200 });
        return new Response('not found', { status: 404 });
      }) as typeof fetch);
      expect(rawFallback.source).toBe('github-raw');
      expect(rawFallback.release?.version).toBe('0.4.0');
      expect(rawFallback.release?.changelog).toContain('Fresh deploy fix');

      // Completely offline returns source: 'offline' cleanly.
      const offline = await fetchLatestRelease('0.3.1', (async () => { throw new Error('offline'); }) as typeof fetch);
      expect(offline.source).toBe('offline');
      expect(offline.release).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('converts Apple Notes HTML and compares semantic versions accurately', () => {
    expect(isNewerVersion('0.4.0', '0.3.1')).toBe(true);
    expect(isNewerVersion('0.3.1', '0.3.1')).toBe(false);
    expect(isNewerVersion('0.3.0', '0.3.1')).toBe(false);
    expect(sanitiseImportFilename('Folder/Café: Notes?.html', 'Apple Notes')).toBe('Apple Notes/Café Notes.md');
    expect(validateImportFile('Note.md', '# Hello', 'md')).toEqual({ ok: true, format: 'md' });
    expect(validateImportFile('Boiler Receipt.pdf', '%PDF-1.4 SECRET', 'md').ok).toBe(false);
    expect(validateImportFile('Disguised.txt', '%PDF-1.4 SECRET', 'txt').ok).toBe(false);
    expect(validateImportFile('Note.md', '# Hello', 'html').ok).toBe(false);
    expect(htmlToMarkdown('<h2>Groceries</h2><ul><li>Milk</li></ul>')).toContain('## Groceries');
    expect(parseGitHubRelease({ tag_name: 'v1.0.0', body: 'Hello' })?.version).toBe('1.0.0');
  });
});

describe('Finding 9: first-run seal needs the deploy-time claim code and is atomic', () => {
  const seal = (h: Awaited<ReturnType<typeof freshOneClickHarness>>, fields: Record<string, string>) =>
    h.call('/setup/seal', {
      method: 'POST',
      headers: { Origin: FRESH_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ vault_name: 'Claimed Vault', ...fields }).toString(),
      redirect: 'manual',
    });
  const login = (h: Awaited<ReturnType<typeof freshOneClickHarness>>, password: string) =>
    h.call('/setup/login', {
      method: 'POST',
      headers: { Origin: FRESH_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password }).toString(),
      redirect: 'manual',
    });

  it('stays locked without a claim secret and rejects a wrong claim code', async () => {
    const locked = await freshOneClickHarness({ SETUP_CLAIM_TOKEN: '' });
    try {
      const page = await (await locked.call('/setup')).text();
      expect(page).toContain('Setup is locked');
      expect(page).toContain('SETUP_CLAIM_TOKEN');
      expect(await (await locked.call('/health')).json()).toMatchObject({ configured: false, setup_claim_ready: false });
      const res = await seal(locked, { claim_token: CLAIM_TOKEN, owner_password: 'f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d' });
      expect(res.status).toBe(503);
      expect(await (await locked.call('/health')).json()).toMatchObject({ configured: false });
    } finally {
      await locked.close();
    }
    const h = await freshOneClickHarness();
    try {
      expect(await (await h.call('/setup')).text()).toContain('name="claim_token"');
      const wrong = await seal(h, { claim_token: 'b'.repeat(20) + 'c9d8e7f6a5b4c3d2e1f0', owner_password: 'f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d' });
      expect(wrong.status).toBe(403);
      const missing = await seal(h, { owner_password: 'f0e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d' });
      expect(missing.status).toBe(403);
      expect(await (await h.call('/health')).json()).toMatchObject({ configured: false });
    } finally {
      await h.close();
    }
  });

  it('lets exactly one of two concurrent seals win, and restores a recorded seal if the KV write was lost', async () => {
    const h = await freshOneClickHarness();
    try {
      const pwA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4-first';
      const pwB = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c-second';
      const [ra, rb] = await Promise.all([
        seal(h, { claim_token: CLAIM_TOKEN, owner_password: pwA }),
        seal(h, { claim_token: CLAIM_TOKEN, owner_password: pwB }),
      ]);
      // The loser sees 409 (lost the coordinator claim) or 401 (KV already sealed by then).
      expect([ra.status, rb.status].filter(x => x === 302)).toHaveLength(1);
      expect([401, 409]).toContain(ra.status === 302 ? rb.status : ra.status);
      const winner = ra.status === 302 ? pwA : pwB;
      const loser = winner === pwA ? pwB : pwA;
      expect((await login(h, winner)).status).toBe(302);
      expect((await login(h, loser)).status).toBe(200); // login page re-rendered with an error
      const kv = h.bindings.OAUTH_KV as KVNamespace;
      const stored = JSON.parse((await kv.get('setup:sealed-config'))!);
      expect(stored.ownerPassword).toBe(winner);

      // Simulate the KV write after the claim being lost: /setup restores it from the coordinator.
      await kv.delete('setup:sealed-config');
      expect(await (await h.call('/health')).json()).toMatchObject({ configured: false });
      const again = await seal(h, { claim_token: CLAIM_TOKEN, owner_password: pwB + '-x' });
      expect(again.status).toBe(409);
      const repaired = await h.call('/setup', { redirect: 'manual' });
      expect(repaired.status).toBe(302);
      expect(JSON.parse((await kv.get('setup:sealed-config'))!).ownerPassword).toBe(winner);
      expect(await (await h.call('/health')).json()).toMatchObject({ configured: true });

      // The coordinator itself admits exactly one claim per claim code, however requests
      // interleave. (A different claim hash replaces the record: that is the deliberate
      // reset path when the owner changes SETUP_CLAIM_TOKEN.)
      const coord = (h.bindings.MIRROR as DurableObjectNamespace).get((h.bindings.MIRROR as DurableObjectNamespace).idFromName('setup-seal'));
      const claim = (hash: string) => coord.fetch('https://mirror.internal/setup-seal/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ claim_hash: hash, config: { probe: true } }) });
      const fresh = 'c'.repeat(64);
      const results = await Promise.all([claim(fresh), claim(fresh), claim(fresh), claim(fresh)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409, 409, 409]);
    } finally {
      await h.close();
    }
  });

  it('keeps an already sealed deployment working without any claim secret', async () => {
    const h = await freshOneClickHarness({ SETUP_CLAIM_TOKEN: '' });
    try {
      const ownerPassword = 'd4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9-already-sealed';
      await (h.bindings.OAUTH_KV as KVNamespace).put('setup:sealed-config', JSON.stringify({
        publicUrl: FRESH_ORIGIN, ownerPassword, syncToken: '0123456789abcdef'.repeat(4).replace(/0/g, 'a').replace(/1/g, 'b'),
        vaultName: 'Old Vault', enableWrites: false, updateChannel: 'stable', sealedAt: '2026-10-01T00:00:00.000Z',
      }));
      expect(await (await h.call('/health')).json()).toMatchObject({ configured: true });
      expect((await login(h, ownerPassword)).status).toBe(302);
      expect((await seal(h, { owner_password: ownerPassword })).status).toBe(401);
    } finally {
      await h.close();
    }
  });

  it('cf-deploy creates and prints a claim code only when the secret is missing and the Worker still needs setup', async () => {
    const logs: string[] = [];
    const calls: { args: string[]; input?: string }[] = [];
    const deps = (secretNames: string[]) => ({
      runWrangler: (args: string[], input?: string) => {
        calls.push({ args, input });
        if (args[0] === 'secret' && args[1] === 'list') return { ok: true, stdout: JSON.stringify(secretNames.map(name => ({ name, type: 'secret_text' }))), stderr: '' };
        if (args[0] === 'deploy') return { ok: true, stdout: 'Published https://notes-app.demo-acct.workers.dev', stderr: '' };
        return { ok: true, stdout: 'ok', stderr: '' };
      },
      randomToken: () => 'feedc0de'.repeat(5),
      log: (m: string) => logs.push(m),
    });
    const created = ensureSetupClaimSecret(deps([]), ['--config', 'wrangler.jsonc']);
    expect(created).toEqual({ created: true, present: true });
    const put = calls.find(c => c.args[0] === 'secret' && c.args[1] === 'put')!;
    expect(put.args).toEqual(['secret', 'put', 'SETUP_CLAIM_TOKEN', '--config', 'wrangler.jsonc']);
    expect(put.input).toBe('feedc0de'.repeat(5) + '\n');
    expect(logs.some(l => l.includes('feedc0de'.repeat(5)))).toBe(true);

    calls.length = 0; logs.length = 0;
    expect(ensureSetupClaimSecret(deps(['SETUP_CLAIM_TOKEN']), [])).toEqual({ created: false, present: true });
    expect(calls.some(c => c.args[1] === 'put')).toBe(false);
    expect(logs.join('\n')).not.toContain('feedc0de');

    // Through runSafeDeploy: skipped for a configured Worker or a usable claim secret;
    // a placeholder left in the deploy form (listed but reported unusable) is replaced.
    const cases: { configured: boolean; ready?: boolean; names: string[]; put: boolean }[] = [
      { configured: true, names: [], put: false },
      { configured: false, ready: true, names: ['SETUP_CLAIM_TOKEN'], put: false },
      { configured: false, ready: false, names: [], put: true },
      { configured: false, ready: false, names: ['SETUP_CLAIM_TOKEN'], put: true },
    ];
    for (const c of cases) {
      calls.length = 0;
      const result = await runSafeDeploy({ ...deps(c.names), fetchHealth: async () => ({ ok: true, status: 200, configured: c.configured, setupClaimReady: c.ready }) }, {
        configPath: 'wrangler.jsonc', workerName: 'example-notes', ensureSetupClaim: true, retryDelayMs: 0,
      });
      expect(calls.some(x => x.args[0] === 'secret' && x.args[1] === 'put'), JSON.stringify(c)).toBe(c.put);
      expect(JSON.stringify(result)).not.toContain('feedc0de');
    }
  });
});
