import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPairingUri,
  discoverObsidianVaults,
  installObsidianPlugin,
  listLocalDeployments,
  validateWorkerName,
} from '../src/installer/core';
import { createWizardServer } from '../src/installer/web';

describe('guided installer core and web wizard', () => {
  let temp: string;

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'ose-installer-test-'));
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  it('validates worker names and pairing URIs strictly', () => {
    expect(validateWorkerName('My-Engine-1')).toBe('my-engine-1');
    for (const bad of ['../etc', 'a', '1start', 'bad name', 'bad;cmd']) {
      expect(() => validateWorkerName(bad)).toThrow();
    }
    const token = 'a'.repeat(64);
    const uri = buildPairingUri('https://demo.example.workers.dev/', token);
    expect(uri).toBe(`obsidian://semantic-engine-setup?server=${encodeURIComponent('https://demo.example.workers.dev')}&token=${token}`);
    expect(() => buildPairingUri('http://insecure.example', token)).toThrow();
    expect(() => buildPairingUri('https://demo.example/path', token)).toThrow();
    expect(() => buildPairingUri('https://demo.example', 'short')).toThrow();
  });

  it('discovers existing Obsidian vaults and ignores stale entries', async () => {
    const vaultA = join(temp, 'Alpha Vault');
    await mkdir(join(vaultA, '.obsidian', 'plugins', 'semantic-engine'), { recursive: true });
    await writeFile(join(vaultA, '.obsidian', 'plugins', 'semantic-engine', 'manifest.json'), '{"version":"0.3.1"}');
    const vaultB = join(temp, 'Beta Vault');
    await mkdir(vaultB, { recursive: true });
    const registry = join(temp, 'obsidian.json');
    await writeFile(registry, JSON.stringify({
      vaults: {
        a: { path: vaultA },
        b: { path: vaultB },
        gone: { path: join(temp, 'Missing Vault') },
      },
    }));

    const found = await discoverObsidianVaults(registry);
    expect(found).toEqual([
      { name: 'Alpha Vault', path: vaultA, pluginInstalled: true },
      { name: 'Beta Vault', path: vaultB, pluginInstalled: false },
    ]);
  });

  it('installs plugin files and updates community-plugins.json without disturbing existing plugins', async () => {
    const vault = join(temp, 'User Vault');
    const src = join(temp, 'dist-plugin');
    await mkdir(join(vault, '.obsidian'), { recursive: true });
    await mkdir(src, { recursive: true });
    await writeFile(join(vault, '.obsidian', 'community-plugins.json'), JSON.stringify(['dataview', 'obsidian42-brat']));
    await writeFile(join(src, 'main.js'), '// plugin');
    await writeFile(join(src, 'manifest.json'), '{"id":"semantic-engine","version":"0.3.1"}');
    await writeFile(join(src, 'styles.css'), '/* css */');

    const first = await installObsidianPlugin({ vaultPath: vault, serverUrl: 'https://demo.example.workers.dev', pluginSourceDir: src });
    expect(first.communityPluginsUpdated).toBe(true);
    const enabled = JSON.parse(await readFile(join(vault, '.obsidian', 'community-plugins.json'), 'utf8'));
    expect(enabled).toEqual(['dataview', 'obsidian42-brat', 'semantic-engine']);
    const data = JSON.parse(await readFile(join(first.pluginDir, 'data.json'), 'utf8'));
    expect(data).toEqual({ server: 'https://demo.example.workers.dev', enabled: false, intervalSeconds: 60 });

    // Re-running is idempotent and does not duplicate community-plugins entries.
    const second = await installObsidianPlugin({ vaultPath: vault, serverUrl: 'https://demo.example.workers.dev', pluginSourceDir: src });
    expect(second.communityPluginsUpdated).toBe(false);
    expect(JSON.parse(await readFile(join(vault, '.obsidian', 'community-plugins.json'), 'utf8'))).toEqual(['dataview', 'obsidian42-brat', 'semantic-engine']);
  });

  it('serves the localhost wizard with CSRF protection and local SVG QR generation', async () => {
    const deployRoot = join(temp, 'deployments');
    const depDir = join(deployRoot, 'demo-engine');
    await mkdir(depDir, { recursive: true });
    await writeFile(join(depDir, 'wrangler.deploy.json'), JSON.stringify({
      name: 'demo-engine',
      vars: { PUBLIC_URL: 'https://demo-engine.example.workers.dev', VAULT_NAME: 'Demo Vault' },
    }));
    await writeFile(join(depDir, 'credentials.json'), JSON.stringify({
      server: 'https://demo-engine.example.workers.dev',
      deviceSyncToken: 'b'.repeat(64),
      ownerConnectionPassword: 'c'.repeat(64),
    }));

    expect((await listLocalDeployments(deployRoot)).map(d => d.workerName)).toEqual(['demo-engine']);

    const { server, csrfToken } = createWizardServer({ rootDir: deployRoot });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;
    try {
      const page = await fetch(base + '/');
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('Obsidian Semantic Engine Setup');

      // Missing CSRF token rejected
      expect((await fetch(base + '/api/deployment?name=demo-engine')).status).toBe(403);
      // Cross-origin request rejected even with token
      expect((await fetch(base + '/api/deployment?name=demo-engine', {
        headers: { 'X-Setup-Token': csrfToken, Origin: 'https://evil.example' },
      })).status).toBe(403);

      const ok = await fetch(base + '/api/deployment?name=demo-engine', {
        headers: { 'X-Setup-Token': csrfToken },
      });
      expect(ok.status).toBe(200);
      const body = await ok.json() as any;
      expect(body.mcpUrl).toBe('https://demo-engine.example.workers.dev/mcp');
      expect(body.pairingUri).toContain('obsidian://semantic-engine-setup?');
      expect(body.qrSvg).toContain('<svg');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
