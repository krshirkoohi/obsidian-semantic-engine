import { describe, it, expect, vi, beforeEach } from 'vitest';
import { harness, ORIGIN, SYNC_TOKEN } from './helpers';
import { R2Vault } from '../src/worker/r2';
import type { Env } from '../src/worker/types';

const notices: string[] = [];
let mockFetchHandler: ((req: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; text: string }>) | null = null;

vi.mock('obsidian', () => {
  class TFile {
    path: string;
    constructor(path: string) { this.path = path; }
  }
  class Plugin {
    app: any;
    private savedData: any = {};
    constructor(app: any) { this.app = app; }
    async loadData() { return this.savedData; }
    async saveData(d: any) { this.savedData = { ...d }; }
    addStatusBarItem() {
      return {
        text: '',
        attrs: {} as Record<string, string>,
        addClass() {},
        setText(t: string) { this.text = t; },
        setAttr(k: string, v: string) { this.attrs[k] = v; },
      };
    }
    addSettingTab() {}
    addRibbonIcon() {}
    addCommand() {}
    registerObsidianProtocolHandler() {}
    registerEvent() {}
    registerDomEvent() {}
  }
  class PluginSettingTab {
    app: any;
    containerEl: any = { empty() {}, createEl() { return {}; } };
    constructor(app: any) { this.app = app; }
  }
  class Setting {
    constructor(_el: any) {}
    setName() { return this; }
    setDesc() { return this; }
    addText() { return this; }
    addButton() { return this; }
    addToggle() { return this; }
  }
  class Modal {
    app: any;
    contentEl: any = { empty() {}, createDiv() { return this; }, createEl() { return { addEventListener() {} }; } };
    titleEl: any = { setText() {} };
    constructor(app: any) { this.app = app; }
    open() {}
    close() {}
  }
  class Notice {
    constructor(message: string) { notices.push(message); }
  }
  const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/');
  const requestUrl = async (opts: { url: string; method?: string; headers?: Record<string, string>; body?: string }) => {
    if (!mockFetchHandler) throw new Error('No mockFetchHandler configured');
    const res = await mockFetchHandler(opts);
    return {
      status: res.status,
      text: res.text,
      get json() {
        return JSON.parse(res.text);
      },
    };
  };
  return { TFile, Plugin, PluginSettingTab, Setting, Modal, Notice, normalizePath, requestUrl };
});

import { TFile } from 'obsidian';
import SemanticEnginePlugin from '../src/plugin/main';

const makeTFile = (p: string): TFile => Object.assign(new TFile(), { path: p });

function createMockObsidianDevice(name: string, initialNotes: Record<string, string> = {}) {
  const storage = new Map<string, unknown>();
  const files = new Map<string, { file: TFile; content: string }>();
  const folders = new Set<string>();
  const trashed = new Map<string, string>();
  for (const [p, c] of Object.entries(initialNotes)) {
    files.set(p, { file: makeTFile(p), content: c });
  }
  const app = {
    loadLocalStorage: (k: string) => storage.get(k) ?? null,
    saveLocalStorage: (k: string, v: unknown) => { storage.set(k, structuredClone(v)); },
    workspace: {
      onLayoutReady: () => {},
      getActiveFile: () => null,
      getLeaf: () => ({ openFile: async () => {} }),
    },
    vault: {
      getName: () => name,
      getMarkdownFiles: () => [...files.values()].map(x => x.file),
      getFiles: () => [...files.values()].map(x => x.file),
      readBinary: async () => new ArrayBuffer(0),
      createBinary: async () => {},
      modifyBinary: async () => {},
      getAbstractFileByPath: (p: string) => {
        if (files.has(p)) return files.get(p)!.file;
        if (folders.has(p)) return { path: p };
        return null;
      },
      read: async (f: TFile) => files.get(f.path)?.content ?? '',
      createFolder: async (p: string) => { folders.add(p); },
      create: async (p: string, content: string) => {
        if (files.has(p)) throw new Error('File already exists: ' + p);
        const f = makeTFile(p);
        files.set(p, { file: f, content });
        return f;
      },
      process: async (f: TFile, fn: (cur: string) => string) => {
        const entry = files.get(f.path);
        if (!entry) throw new Error('Missing file');
        entry.content = fn(entry.content);
        return entry.content;
      },
      trash: async (f: TFile) => {
        const entry = files.get(f.path);
        if (entry) {
          trashed.set(f.path, entry.content);
          files.delete(f.path);
        }
      },
      on: () => ({}),
    },
  };
  // Provide minimal window timer stubs for Node test environment.
  (globalThis as any).window ??= {
    setInterval: setInterval.bind(globalThis),
    clearInterval: clearInterval.bind(globalThis),
    setTimeout: setTimeout.bind(globalThis),
    clearTimeout: clearTimeout.bind(globalThis),
  };
  (globalThis as any).document ??= { visibilityState: 'visible' };

  const plugin = new (SemanticEnginePlugin as any)(app) as SemanticEnginePlugin;
  return { plugin, app, files, trashed, storage };
}

describe('SemanticEnginePlugin end-to-end commuter harness (plugin <-> Miniflare Worker)', () => {
  beforeEach(() => {
    notices.length = 0;
    mockFetchHandler = null;
  });

  it('handles bus captive Wi-Fi HTML pages, empty proxy JSON, delivery receipts and conflict resolution end-to-end', async () => {
    const h = await harness('r2');
    try {
      const vault = new R2Vault(h.bindings as unknown as Env);
      let interceptMode: 'none' | 'captive-html' | 'empty-json' | 'drop-writes' = 'none';

      mockFetchHandler = async opts => {
        if (interceptMode === 'captive-html') {
          return { status: 200, text: '<!doctype html><html><body>Sign in to Bus Wi-Fi</body></html>' };
        }
        if (interceptMode === 'empty-json') {
          return { status: 200, text: '{}' };
        }
        if (interceptMode === 'drop-writes' && opts.method === 'PUT') {
          return { status: 503, text: JSON.stringify({ error: 'Cell tower handoff failed' }) };
        }
        const res = await h.mf.dispatchFetch(opts.url, {
          method: opts.method || 'GET',
          headers: opts.headers,
          body: opts.body,
        });
        return { status: res.status, text: await res.text() };
      };

      const phone = createMockObsidianDevice('Kurush Vault', {
        'Bus/Morning dictation.md': 'Walking to stop: review sprint board.',
      });
      await phone.plugin.onload();
      await phone.plugin.setServer(ORIGIN);
      phone.plugin.saveToken(SYNC_TOKEN);
      phone.plugin.settings.enabled = true;

      // 1. Bus captive Wi-Fi intercepts HTTPS with 200 OK HTML login page.
      interceptMode = 'captive-html';
      await phone.plugin.sync(false);
      expect(phone.plugin.status).toBe('Offline or needs attention');
      expect(phone.plugin.lastError).toContain('Wi-Fi sign-in page');
      expect(Object.keys(phone.plugin.state.conflicts)).toEqual([]);
      expect(phone.files.get('Bus/Morning dictation.md')?.content).toBe('Walking to stop: review sprint board.');

      // 2. Broken proxy returns 200 OK with "{}" -> rejected before touching vault!
      interceptMode = 'empty-json';
      await phone.plugin.sync(false);
      expect(phone.plugin.status).toBe('Offline or needs attention');
      expect(Object.keys(phone.plugin.state.conflicts)).toEqual([]);

      // 3. Signal drops during PUT upload -> calm transient status, ZERO fake conflicts or popup toast spam!
      interceptMode = 'drop-writes';
      notices.length = 0;
      await phone.plugin.sync(false);
      expect(phone.plugin.status).toBe('Waiting for connection (saved locally)');
      expect(Object.keys(phone.plugin.state.conflicts)).toEqual([]);
      expect(notices).toEqual([]);

      // 4. Signal clears -> note uploads, AI writes a new note, phone downloads & sends receipt automatically!
      interceptMode = 'none';
      const connMsg = await phone.plugin.testConnection();
      expect(connMsg).toContain('R2');

      await phone.plugin.sync(false);
      expect(phone.plugin.status).toBe('Synced');
      expect((await vault.read('Bus/Morning dictation.md')).content).toBe('Walking to stop: review sprint board.');

      const aiOp = await vault.operate({
        id: 'plugin-e2e-ai-write-001',
        path: 'Inbox/Voice reply.md',
        kind: 'write',
        expected: null,
        content: '# Action items\n1. Order part',
      });
      await phone.plugin.sync(false);
      expect(phone.plugin.status).toBe('Synced');
      expect(phone.files.get('Inbox/Voice reply.md')?.content).toBe('# Action items\n1. Order part');

      // Verify plugin automatically acknowledged delivery to R2!
      const opStatus = await vault.operationStatus('plugin-e2e-ai-write-001');
      expect(opStatus.delivery).toBe('acknowledged');
      expect(opStatus.applied_devices).toContain(phone.plugin.deviceId());

      // 5. Simulate real conflict (phone edits offline while AI appends in cloud), then resolve via plugin UI action!
      phone.files.get('Inbox/Voice reply.md')!.content = '# Action items\n1. Order part (phone edit)';
      await vault.operate({
        id: 'plugin-e2e-ai-write-002',
        path: 'Inbox/Voice reply.md',
        kind: 'append',
        expected: aiOp.sha,
        content: '\n2. Book courier',
      });

      await phone.plugin.sync(false);
      expect(phone.plugin.status).toBe('1 notes need attention');
      expect(phone.plugin.state.conflicts['Inbox/Voice reply.md']).toBeTruthy();
      expect((await vault.operationStatus('plugin-e2e-ai-write-002')).delivery).toBe('conflict');

      // Resolve conflict using "Use cloud copy" -> safety backup of local copy kept in Semantic Engine Conflicts/!
      const resolved = await phone.plugin.resolvePath('Inbox/Voice reply.md', 'remote');
      expect(resolved).toBe(true);
      expect(phone.plugin.state.conflicts['Inbox/Voice reply.md']).toBeUndefined();
      expect(phone.files.get('Inbox/Voice reply.md')?.content).toBe('# Action items\n1. Order part\n2. Book courier');
      const backupPaths = [...phone.files.keys()].filter(p => p.startsWith('Semantic Engine Conflicts/'));
      expect(backupPaths.length).toBeGreaterThanOrEqual(1);

      // Next sync updates receipt from 'conflict' -> 'acknowledged'!
      await phone.plugin.sync(false);
      expect(phone.plugin.status).toBe('Synced');
      expect((await vault.operationStatus('plugin-e2e-ai-write-002')).delivery).toBe('acknowledged');

      phone.plugin.onunload();
    } finally {
      await h.close();
    }
  });
});
