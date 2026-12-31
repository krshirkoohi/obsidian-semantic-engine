import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { parseNote, validDate } from '../src/worker/markdown';
import { emptyState, recordLocalDelete, recordLocalRename, syncVaultDelta, type DeltaRemoteVault, type LocalVault } from '../src/plugin/sync';
import { discoverCredentials, pickLatestSnapshotKey, resolveBackupSource } from '../scripts/backup.mjs';
import { digest, HttpError, MAX_NOTE_BYTES } from '../src/shared';
import { harness, ORIGIN, PASSWORD, SYNC_TOKEN } from './helpers';

vi.mock('obsidian', () => {
  class TFile {
    path: string;
    stat = { mtime: 1000, size: 10 };
    constructor(path = '') { this.path = path; }
  }
  class Plugin {
    app: any;
    private savedData: any = {};
    constructor(app: any) { this.app = app; }
    async loadData() { return this.savedData; }
    async saveData(d: any) { this.savedData = { ...d }; }
    addStatusBarItem() { return { addClass() {}, setText() {}, setAttr() {} }; }
    addSettingTab() {}
    addRibbonIcon() {}
    addCommand() {}
    registerObsidianProtocolHandler() {}
    registerEvent() {}
    registerDomEvent() {}
  }
  class PluginSettingTab {}
  class Setting { setName() { return this; } setDesc() { return this; } addText() { return this; } addButton() { return this; } addToggle() { return this; } }
  class Modal { open() {} close() {} }
  class Notice {}
  const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/');
  const requestUrl = async (opts: any) => {
    if (!activeRequestHandler) throw new Error('No activeRequestHandler');
    const r = await activeRequestHandler(opts);
    return { status: r.status, text: r.text, headers: r.headers || {}, arrayBuffer: r.arrayBuffer || new ArrayBuffer(0), get json() { return JSON.parse(r.text); } };
  };
  return { TFile, Plugin, PluginSettingTab, Setting, Modal, Notice, normalizePath, requestUrl };
});

let activeRequestHandler: ((opts: any) => Promise<{ status: number; text: string; headers?: Record<string, string>; arrayBuffer?: ArrayBuffer }>) | null = null;

import { TFile } from 'obsidian';
import SemanticEnginePlugin from '../src/plugin/main';

describe('Fresh full-project audit: hidden edge cases and end-to-end proofs', () => {
  describe('Markdown parser real-world Obsidian edge cases', () => {
    it('parses YAML frontmatter with UTF-8 BOM, trailing delimiter spaces, singular tag/alias and ISO Date & time properties', async () => {
      const note = [
        '\uFEFF---   ',
        'title: Morning Standup',
        'tag: engineering, sprint/q4',
        'alias: Standup',
        'date: 2026-12-31T09:30:00Z',
        '---  ',
        '# Body Heading',
        'Notes for [[Team/Roadmap]] #backend',
      ].join('\n');

      const parsed = await parseNote('Meetings/Standup.md', 'a'.repeat(64), note);
      expect(parsed.title).toBe('Morning Standup');
      expect(parsed.date).toBe('2026-12-31');
      expect(parsed.dateSource).toBe('frontmatter.date');
      expect(parsed.tags).toEqual(expect.arrayContaining(['engineering', 'sprint/q4', 'backend']));
      expect(parsed.aliases).toEqual(['Standup']);
      expect(parsed.links).toEqual(['Team/Roadmap']);

      expect(validDate('2026-10-04 14:30')).toBe('2026-10-04');
      expect(validDate('2026-10-04T14:30:00+01:00')).toBe('2026-10-04');
      expect(validDate('2026-02-30T10:00:00Z')).toBeNull();
    });

    it('handles single-line triple-backtick inline code and 4-backtick outer fences without blinding headings, tags or links', async () => {
      const note = [
        '# Prompt Guide',
        'Single-line inline triple backticks: ```const x = 1;``` on one line.',
        '## After Inline Code',
        'Link after inline code: [[TargetA]] and #tag_after_inline',
        '````markdown',
        '```python',
        '# Inside nested fence',
        '[[IgnoredInnerLink]] #ignored_inner_tag',
        '```',
        '````',
        '## Final Section',
        '[[TargetB]] #real_final_tag',
      ].join('\n');

      const parsed = await parseNote('Guides/Prompts.md', 'b'.repeat(64), note);
      expect(parsed.links).toEqual(['TargetA', 'TargetB']);
      expect(parsed.tags).toEqual(['tag_after_inline', 'real_final_tag']);
      expect(parsed.chunks.map(c => c.heading)).toEqual(['Prompt Guide', 'After Inline Code', 'Final Section']);
    });

    it('sets exact non-overlapping lineEnd when a >1200-char chunk flushes at a line boundary', async () => {
      const line1 = 'a'.repeat(700);
      const line2 = 'b'.repeat(450);
      const line3 = 'c'.repeat(300);
      const parsed = await parseNote('Long.md', 'c'.repeat(64), `${line1}\n${line2}\n${line3}`);
      expect(parsed.chunks).toHaveLength(2);
      expect(parsed.chunks[0].lineStart).toBe(1);
      expect(parsed.chunks[0].lineEnd).toBe(2);
      expect(parsed.chunks[1].lineStart).toBe(3);
      expect(parsed.chunks[1].lineEnd).toBe(3);
    });
  });

  describe('Plugin rename state machine, UTF-8 byte limits and delta conflict resolution', () => {
    it('preserves unsynced create-then-rename (Untitled.md -> Ideas.md), folder renames and chained offline renames', async () => {
      const state = emptyState();

      // 1. Cmd+N creates Untitled.md (dirty, not yet in state.files), then user renames to Ideas.md before first sync.
      state.dirty = ['Untitled.md'];
      recordLocalRename(state, 'Untitled.md', 'Ideas.md', ['Ideas.md']);
      expect(state.dirty).toEqual(['Ideas.md']);
      expect(state.pendingRenames).toEqual({});

      // 2. Folder rename Projects/Alpha -> Projects/Beta remaps all tracked nested notes into pendingRenames + dirty.
      state.files['Projects/Alpha/Spec.md'] = { sha: '1'.repeat(64), hash: 'h1' };
      state.files['Projects/Alpha/Sub/Plan.md'] = { sha: '2'.repeat(64), hash: 'h2' };
      recordLocalRename(state, 'Projects/Alpha', 'Projects/Beta', [
        'Ideas.md',
        'Projects/Beta/Spec.md',
        'Projects/Beta/Sub/Plan.md',
      ]);
      expect(state.pendingRenames).toEqual({
        'Projects/Beta/Spec.md': 'Projects/Alpha/Spec.md',
        'Projects/Beta/Sub/Plan.md': 'Projects/Alpha/Sub/Plan.md',
      });
      expect(state.deleted).toEqual(expect.arrayContaining(['Projects/Alpha/Spec.md', 'Projects/Alpha/Sub/Plan.md']));
      expect(state.dirty).toEqual(expect.arrayContaining(['Projects/Beta/Spec.md', 'Projects/Beta/Sub/Plan.md']));

      // 3. Chained rename Projects/Beta/Spec.md -> Projects/Beta/FinalSpec.md collapses to original tracked source.
      recordLocalRename(state, 'Projects/Beta/Spec.md', 'Projects/Beta/FinalSpec.md', ['Projects/Beta/FinalSpec.md']);
      expect(state.pendingRenames?.['Projects/Beta/Spec.md']).toBeUndefined();
      expect(state.pendingRenames?.['Projects/Beta/FinalSpec.md']).toBe('Projects/Alpha/Spec.md');

      // 4. Rename back to original path cancels pending rename and deletion cleanly.
      recordLocalRename(state, 'Projects/Beta/FinalSpec.md', 'Projects/Alpha/Spec.md', ['Projects/Alpha/Spec.md']);
      expect(state.pendingRenames?.['Projects/Alpha/Spec.md']).toBeUndefined();
      expect(state.deleted).not.toContain('Projects/Alpha/Spec.md');
      expect(state.dirty).toContain('Projects/Alpha/Spec.md');

      // 5. Deleting a pending rename destination deletes the original tracked source.
      recordLocalDelete(state, 'Projects/Beta/Sub/Plan.md');
      expect(state.pendingRenames?.['Projects/Beta/Sub/Plan.md']).toBeUndefined();
      expect(state.deleted).toContain('Projects/Alpha/Sub/Plan.md');
    });

    it('catches multi-byte UTF-8 notes exceeding 256 KiB preflight even when UTF-16 length is under 262,144', async () => {
      // 70,000 4-byte emojis = 140,000 UTF-16 units (< 262,144), 280,000 UTF-8 bytes (> 262,144).
      const bigEmojiNote = '🎉'.repeat(70_000);
      expect(bigEmojiNote.length).toBeLessThan(MAX_NOTE_BYTES);
      expect(new TextEncoder().encode(bigEmojiNote).length).toBeGreaterThan(MAX_NOTE_BYTES);

      let pushCalled = false;
      const local: LocalVault = {
        paths: async () => ['Emoji.md'],
        read: async p => (p === 'Emoji.md' ? bigEmojiNote : null),
        replace: async () => {},
        trash: async () => {},
        conflict: async () => {},
      };
      const remote: DeltaRemoteVault = {
        delta: async () => ({ expired: false, events: [], next_cursor: 0, has_more: false, head_seq: 0 }),
        snapshot: async () => ({ snapshot_seq: 0, notes: [], next_after: null, has_more: false }),
        push: async () => { pushCalled = true; return { head_seq: 0, results: [] }; },
        read: async () => { throw new HttpError(404, 'Not found'); },
        setCursor: async () => {},
      };
      const state = emptyState();
      state.cursor = 0;
      state.lastFullReconcileAt = Date.now();
      state.dirty = ['Emoji.md'];

      const res = await syncVaultDelta(local, remote, state, async () => {}, 'device-utf8-test-0001');
      expect(pushCalled).toBe(false);
      expect(res.tooLarge).toEqual(['Emoji.md']);
      expect(state.conflicts['Emoji.md']).toMatch(/too large to sync/i);
    });

    it('uploads local copy immediately under delta_sync after resolving a conflict with Keep this device', async () => {
      (globalThis as any).window ??= globalThis;
      (globalThis as any).document ??= { visibilityState: 'visible' };
      const h = await harness('r2', { VAULT_ENGINE: 'do' });
      try {
        activeRequestHandler = async opts => {
          const rel = opts.url.startsWith(ORIGIN) ? opts.url.slice(ORIGIN.length) : opts.url;
          const res = await h.call(rel, { method: opts.method || 'GET', headers: opts.headers, body: opts.body });
          return { status: res.status, text: await res.text() };
        };

        // Seed cloud note v1 -> sync device -> edit offline on device AND update cloud to v2 -> sync conflicts -> resolve 'local' -> sync uploads!
        await h.api('/api/note', 'PUT', { path: 'Work/Plan.md', content: '# Plan v1', expected_sha: null });

        const files = new Map<string, { file: TFile; content: string }>();
        const storage = new Map<string, unknown>();
        const makeFile = (p: string, c: string) => {
          const now = Date.now();
          const f = Object.assign(new TFile(), { path: p, stat: { ctime: now, mtime: now, size: c.length } });
          return { file: f, content: c };
        };
        const app: any = {
          loadLocalStorage: (k: string) => storage.get(k) ?? null,
          saveLocalStorage: (k: string, v: unknown) => storage.set(k, structuredClone(v)),
          workspace: { onLayoutReady: () => {}, getActiveFile: () => null, getLeaf: () => ({ openFile: async () => {} }) },
          vault: {
            getName: () => 'DeltaResolveVault',
            getMarkdownFiles: () => [...files.values()].map(x => x.file),
            getFiles: () => [...files.values()].map(x => x.file),
            getAbstractFileByPath: (p: string) => files.get(p)?.file ?? null,
            read: async (f: TFile) => files.get(f.path)?.content ?? '',
            createFolder: async () => {},
            create: async (p: string, c: string) => { const e = makeFile(p, c); files.set(p, e); return e.file; },
            process: async (f: TFile, fn: (c: string) => string) => { const e = files.get(f.path)!; e.content = fn(e.content); return e.content; },
            trash: async (f: TFile) => { files.delete(f.path); },
          },
        };

        const plugin = new SemanticEnginePlugin(app, { id: 'semantic-engine', version: '0.4.3' } as any);
        await plugin.onload();
        await plugin.setServer(ORIGIN);
        plugin.saveToken(SYNC_TOKEN);
        plugin.settings.enabled = true;

        // First sync pulls v1.
        await plugin.sync(false);
        expect(files.get('Work/Plan.md')?.content).toBe('# Plan v1');
        const v1Sha = plugin.state.files['Work/Plan.md'].sha;

        // Cloud moves to v2 while local file changes WITHOUT dirty queue (simulating edit while closed or post-clear).
        await h.api('/api/note', 'PUT', { path: 'Work/Plan.md', content: '# Plan v2 (cloud)', expected_sha: v1Sha });
        files.set('Work/Plan.md', makeFile('Work/Plan.md', '# Plan v2 (device winner)'));
        plugin.state.dirty = [];

        // Pull detects conflict.
        await plugin.sync(false);
        expect(plugin.state.conflicts['Work/Plan.md']).toBeTruthy();
        expect(plugin.state.dirty).toEqual([]);

        // Resolve choosing 'local' ("Keep this device"), then run delta sync: local copy MUST upload to cloud!
        const ok = await plugin.resolvePath('Work/Plan.md', 'local');
        expect(ok).toBe(true);
        expect(plugin.state.dirty).toContain('Work/Plan.md');

        await plugin.sync(false);
        const live = (await (await h.api('/api/note?path=' + encodeURIComponent('Work/Plan.md'))).json()) as any;
        expect(live.content).toBe('# Plan v2 (device winner)');
        expect(plugin.status).toBe('Synced');
        plugin.onunload();
      } finally {
        activeRequestHandler = null;
        await h.close();
      }
    });
  });

  describe('VaultCoordinator attachment case-collision, MCP fetch on attachments, and wildcard-safe path_prefix', () => {
    it('rejects case-colliding attachments with 409 on VaultCoordinator instead of silently overwriting, and allows MCP fetch on attachment hits', async () => {
      const h = await harness('r2', { VAULT_ENGINE: 'do' });
      try {
        const pdf1 = new TextEncoder().encode('%PDF-1.4 invoice one');
        const pdf2 = new TextEncoder().encode('%PDF-1.4 invoice two');

        const r1 = await h.call('/api/attachment?path=' + encodeURIComponent('Receipts/invoice.pdf'), {
          method: 'PUT',
          headers: { Authorization: `Bearer ${SYNC_TOKEN}`, 'Content-Type': 'application/pdf' },
          body: pdf1,
        });
        expect(r1.status).toBe(200);
        const a1 = (await r1.json()) as { sha: string };

        // Uploading Receipts/Invoice.pdf (different case) with expectedSha null MUST return 409 and preserve Receipts/invoice.pdf!
        const r2 = await h.call('/api/attachment?path=' + encodeURIComponent('Receipts/Invoice.pdf'), {
          method: 'PUT',
          headers: { Authorization: `Bearer ${SYNC_TOKEN}`, 'Content-Type': 'application/pdf' },
          body: pdf2,
        });
        expect(r2.status).toBe(409);

        const list = (await (await h.api('/api/attachments')).json()) as any;
        expect(list.attachments).toHaveLength(1);
        expect(list.attachments[0].path).toBe('Receipts/invoice.pdf');
        expect(list.attachments[0].sha).toBe(a1.sha);

        // Index the attachment, then verify OAuth MCP search -> fetch(result.id) succeeds for attachment paths!
        await h.sync();

        // Mint OAuth access token via register -> authorize -> token
        const reg = (await (await h.call('/oauth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ client_name: 'Audit MCP', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
        })).json()) as any;
        const verifier = 'v'.repeat(64);
        const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const authUrl = `/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent('https://chatgpt.com/connector_platform_oauth_redirect')}&code_challenge=${challenge}&code_challenge_method=S256&state=st1&resource=${encodeURIComponent(ORIGIN + '/mcp')}`;
        const getConsent = await h.call(authUrl);
        const html = await getConsent.text();
        const cookie = getConsent.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');
        const handle = html.match(/name="handle" value="([^"]+)"/)![1];
        const postConsent = await h.call('/authorize', {
          method: 'POST',
          headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ handle, password: PASSWORD, decision: 'approve' }).toString(),
          redirect: 'manual',
        });
        const code = new URL(postConsent.headers.get('Location')!).searchParams.get('code')!;
        const tok = (await (await h.call('/oauth/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: reg.client_id, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', code_verifier: verifier, resource: ORIGIN + '/mcp' }).toString(),
        })).json()) as any;

        const client = new Client({ name: 'audit-mcp', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(ORIGIN + '/mcp'), {
          requestInit: { headers: { Authorization: `Bearer ${tok.access_token}` } },
          fetch: ((input: any, init: any) => h.mf.dispatchFetch(input.toString(), init)) as any,
        });
        await client.connect(transport);

        const searchRes = await client.callTool({ name: 'search', arguments: { query: 'invoice pdf' } });
        expect(searchRes.isError).not.toBe(true);
        const parsedSearch = JSON.parse((searchRes.content as any)[0].text);
        expect(parsedSearch.results.some((r: any) => r.id === 'Receipts/invoice.pdf')).toBe(true);

        const fetchAtt = await client.callTool({ name: 'fetch', arguments: { id: 'Receipts/invoice.pdf' } });
        expect(fetchAtt.isError).not.toBe(true);
        const parsedFetch = JSON.parse((fetchAtt.content as any)[0].text);
        expect(parsedFetch.id).toBe('Receipts/invoice.pdf');
        expect(parsedFetch.text).toContain('PDF attachment');
        expect(parsedFetch.properties.attachment).toBe(true);

        const fetchExcluded = await client.callTool({ name: 'fetch', arguments: { id: 'Private/Secret.pdf' } });
        expect(fetchExcluded.isError).toBe(true);

        await client.close();
      } finally {
        await h.close();
      }
    });

    it('keeps path_prefix exact against _ / % wildcards and case mismatches, excludes self-links in getContext, and honours /api/history limit', async () => {
      const h = await harness('r2', { VAULT_ENGINE: 'do' });
      try {
        // Populate 65 case-mismatched notes that would previously starve SQLite LIKE's LIMIT 60, plus 1 exact match and 1 underscore trap.
        const ops = [];
        for (let i = 0; i < 62; i++) {
          ops.push({
            op_id: `seed-lower-note-${String(i).padStart(4, '0')}`,
            kind: 'write',
            path: `projects/2026_q1/Note-${i}.md`,
            expected_sha: null,
            content: `# Lower ${i}\n quarterly budget target alpha`,
          });
        }
        for (let i = 0; i < ops.length; i += 20) {
          await h.api('/api/sync/push', 'POST', { operations: ops.slice(i, i + 20) });
        }
        await h.api('/api/note', 'PUT', {
          path: 'Projects/2026XQ1/Decoy.md',
          content: '# Decoy\n quarterly budget target alpha',
          expected_sha: null,
        });
        await h.api('/api/note', 'PUT', {
          path: 'Projects/2026_Q1/Real.md',
          content: '# Real\n quarterly budget target alpha [[Real]] [[Peer]]',
          expected_sha: null,
        });
        await h.api('/api/note', 'PUT', {
          path: 'Projects/2026_Q1/Peer.md',
          content: '# Peer\n companion note',
          expected_sha: null,
        });
        for (let i = 0; i < 10; i++) {
          const r = await h.sync();
          if (r.complete) break;
        }

        // Exact keyword search with path_prefix 'Projects/2026_Q1/' must find Real.md (not starved by 62 lowercase notes, and never matching 2026XQ1).
        const s = (await (await h.api('/api/search', 'POST', {
          query: 'quarterly budget target alpha',
          mode: 'keyword',
          path_prefix: 'Projects/2026_Q1/',
        })).json()) as any;
        expect(s.results.map((r: any) => r.id)).toEqual(['Projects/2026_Q1/Real.md']);

        // Self-link [[Real]] is excluded from linked_notes while [[Peer]] is present.
        const { getContext } = await import('../src/worker/search');
        const ctx = await getContext(
          { ...(h.bindings as any), STORAGE_BACKEND: 'r2', VAULT_ENGINE: 'do', EXCLUDED_PREFIXES: 'Private', VAULT_NAME: 'Test vault' },
          'Projects/2026_Q1/Real.md'
        );
        expect(ctx.linked_notes.map((n: any) => n.path)).toEqual(['Projects/2026_Q1/Peer.md']);

        // Build >10 revisions on Peer.md and verify /api/history?limit=15 returns all 13 revisions while default returns 10.
        let curSha = ((await (await h.api('/api/note?path=' + encodeURIComponent('Projects/2026_Q1/Peer.md'))).json()) as any).sha;
        for (let rev = 2; rev <= 13; rev++) {
          const w = (await (await h.api('/api/note', 'PUT', {
            path: 'Projects/2026_Q1/Peer.md',
            content: `# Peer revision ${rev}`,
            expected_sha: curSha,
          })).json()) as any;
          curSha = w.sha;
        }
        const defaultHist = (await (await h.api('/api/history?path=' + encodeURIComponent('Projects/2026_Q1/Peer.md'))).json()) as any;
        expect(defaultHist.versions).toHaveLength(10);
        expect(defaultHist.truncated).toBe(true);

        const deepHist = (await (await h.api('/api/history?path=' + encodeURIComponent('Projects/2026_Q1/Peer.md') + '&limit=15')).json()) as any;
        expect(deepHist.versions).toHaveLength(13);
        expect(deepHist.truncated).toBe(false);
      } finally {
        await h.close();
      }
    });
  });

  describe('Backup source resolution, /setup batch collision deduplication and DO pre-update backup', () => {
    it('prevents silent stale manifest backups on VAULT_ENGINE=do deployments and prefers live API or latest R2 snapshot', async () => {
      const doConfig = { name: 'my-ose', vars: { VAULT_ENGINE: 'do', PUBLIC_URL: 'https://my-ose.example.workers.dev' } };

      // 1. Refuses to fall back to stale vault/manifest.json when DO engine has no reachable snapshot or token.
      await expect(
        resolveBackupSource({
          argv: ['node', 'backup.mjs'],
          env: {},
          config: doConfig,
          bucket: 'my-ose-vault',
          scopePrefix: 'tenants/default/vaults/default',
          fsRead: async () => { throw new Error('ENOENT'); },
          fetcher: async () => new Response('err', { status: 500 }),
        })
      ).rejects.toThrow(/refusing to fall back to a missing or stale legacy vault\/manifest\.json/i);

      // 2. Uses POST /api/backup/snapshot automatically when credentials are discovered.
      const viaApi = await resolveBackupSource({
        argv: ['node', 'backup.mjs'],
        env: { OSE_SYNC_TOKEN: 't'.repeat(40) },
        config: doConfig,
        bucket: 'my-ose-vault',
        scopePrefix: 'tenants/default/vaults/default',
        fsRead: async () => { throw new Error('ENOENT'); },
        fetcher: async (url: any) => {
          expect(String(url)).toBe('https://my-ose.example.workers.dev/api/backup/snapshot');
          return Response.json({ key: 'tenants/default/vaults/default/backups/snapshot-42-2026-12-31.json' });
        },
      });
      expect(viaApi).toEqual({ mode: 'snapshot', snapshotKey: 'tenants/default/vaults/default/backups/snapshot-42-2026-12-31.json' });

      // 3. Discovers ~/.obsidian-semantic-engine/<worker>/credentials.json and picks newest R2 snapshot key.
      const creds = await discoverCredentials({
        argv: ['node', 'backup.mjs'],
        env: {},
        config: { name: 'my-ose' },
        home: '/Users/tester',
        fsRead: async (p: string) => {
          if (p === '/Users/tester/.obsidian-semantic-engine/my-ose/credentials.json') {
            return JSON.stringify({ server: 'https://my-ose.workers.dev/', deviceSyncToken: 'tok-123' });
          }
          throw new Error('ENOENT');
        },
      });
      expect(creds).toEqual({ server: 'https://my-ose.workers.dev', deviceSyncToken: 'tok-123' });

      expect(
        pickLatestSnapshotKey([
          { key: 'tenants/default/vaults/default/backups/snapshot-10-2026-12-29.json', uploaded: '2026-12-29T00:00:00Z' },
          { key: 'tenants/default/vaults/default/backups/snapshot-25-2026-12-31.json', uploaded: '2026-12-31T00:00:00Z' },
        ])
      ).toBe('tenants/default/vaults/default/backups/snapshot-25-2026-12-31.json');
    });

    it('deduplicates colliding filenames in a single /setup/import batch so notes do not overwrite each other', async () => {
      const h = await harness('r2', { VAULT_ENGINE: 'do' });
      try {
        // Sign in to /setup
        const loginRes = await h.call('/setup/login', {
          method: 'POST',
          headers: { Origin: ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ password: PASSWORD + '\n' }).toString(),
          redirect: 'manual',
        });
        expect(loginRes.status).toBe(302);
        const cookie = loginRes.headers.getSetCookie().map(s => s.split(';')[0]).join('; ');

        // Import three files whose sanitised names collide (including case-only collision).
        const imp = await h.call('/setup/import', {
          method: 'POST',
          headers: { Origin: ORIGIN, Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            files: [
              { filename: 'Shopping List.html', content: '<h1>Shopping List</h1><p>Milk</p>', format: 'html', folder: 'Apple Notes' },
              { filename: 'Shopping List.txt', content: 'Bread and eggs', format: 'txt', folder: 'Apple Notes' },
              { filename: 'shopping list.md', content: '# Hardware\nScrews', format: 'md', folder: 'Apple Notes' },
            ],
          }),
        });
        expect(imp.status).toBe(200);
        const data = (await imp.json()) as any;
        expect(data.imported_count).toBe(3);
        expect(data.imported).toEqual([
          'Apple Notes/Shopping List.md',
          'Apple Notes/Shopping List (2).md',
          'Apple Notes/shopping list (3).md',
        ]);

        const n1 = (await (await h.api('/api/note?path=' + encodeURIComponent('Apple Notes/Shopping List.md'))).json()) as any;
        const n2 = (await (await h.api('/api/note?path=' + encodeURIComponent('Apple Notes/Shopping List (2).md'))).json()) as any;
        const n3 = (await (await h.api('/api/note?path=' + encodeURIComponent('Apple Notes/shopping list (3).md'))).json()) as any;
        expect(n1.content).toContain('Milk');
        expect(n2.content).toContain('Bread and eggs');
        expect(n3.content).toContain('Screws');

        // Root route mentions /setup
        const rootText = await (await h.call('/')).text();
        expect(rootText).toContain('/setup');
      } finally {
        await h.close();
      }
    });
  });
});
