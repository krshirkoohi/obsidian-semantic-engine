import { Notice, Plugin, PluginSettingTab, Setting, TFile, requestUrl, normalizePath, Modal } from 'obsidian';
import { APP_VERSION, attachmentMeta, CONFLICT_FOLDER, digest, digestBytes, endpoint, included, includedAttachment, HttpError, type NoteContent, type RemoteAttachment, type RemoteNote } from '../shared';
import { conflictSourcePath, emptyState, syncVault, deliveryReceipt, type Delivery, type LocalVault, type RemoteVault, type SyncProgress, type SyncState } from './sync';
import { attachmentConflictPath, emptyAttachmentState, syncAttachments, type AttachmentSyncState, type LocalBinaryVault, type RemoteBinaryVault } from './attachments';
import { applyPluginUpdate, checkLatestPluginRelease, type UpdateCheckResult } from './updater';

interface Settings { server: string; enabled: boolean; intervalSeconds: number }
interface CloudStatus {
  sync?: { source_notes?: number; indexed_notes?: number; remaining?: number; last_attempt?: string; complete?: boolean };
  last_complete?: { at?: string };
  last_error?: { message?: string; at?: string };
  errors?: { path: string; error: string }[];
}
const defaults: Settings = { server: '', enabled: false, intervalSeconds: 60 };

export default class SemanticEnginePlugin extends Plugin {
  settings: Settings = { ...defaults };
  state: SyncState = emptyState();
  attachmentState: AttachmentSyncState = emptyAttachmentState();
  token = '';
  busy = false;
  syncProgress: SyncProgress | null = null;
  status = 'Not connected';
  lastSyncAt: string | null = null;
  lastError: string | null = null;
  private rerun = false;
  private statusEl!: HTMLElement;
  private timer: number | undefined;
  private intervalId: number | undefined;
  private suppress = new Set<string>();
  private excluded: string[] = [];

  private stateKey() { return `semantic-engine:${this.app.vault.getName()}:${this.settings.server}`; }

  deviceId(): string {
    const key = this.stateKey() + ':device-id';
    let id = this.app.loadLocalStorage(key) as string | null;
    if (!id) { id = crypto.randomUUID(); this.app.saveLocalStorage(key, id); }
    return id;
  }

  private loadDevice() {
    this.token = this.app.loadLocalStorage(this.stateKey() + ':token') || '';
    const raw = this.app.loadLocalStorage(this.stateKey() + ':state') as Partial<SyncState> | null;
    this.state = {
      files: raw?.files && typeof raw.files === 'object' ? raw.files : {},
      deleted: Array.isArray(raw?.deleted) ? raw.deleted : [],
      conflicts: raw?.conflicts && typeof raw.conflicts === 'object' ? raw.conflicts : {},
    };
    const rawAtt = this.app.loadLocalStorage(this.stateKey() + ':attachments') as Partial<AttachmentSyncState> | null;
    this.attachmentState = {
      files: rawAtt?.files && typeof rawAtt.files === 'object' ? rawAtt.files : {},
      deleted: Array.isArray(rawAtt?.deleted) ? rawAtt.deleted : [],
      conflicts: rawAtt?.conflicts && typeof rawAtt.conflicts === 'object' ? rawAtt.conflicts : {},
    };
  }

  async checkpoint() { this.app.saveLocalStorage(this.stateKey() + ':state', this.state); }
  async checkpointAttachments() { this.app.saveLocalStorage(this.stateKey() + ':attachments', this.attachmentState); }

  private resetInterval() {
    if (this.intervalId) window.clearInterval(this.intervalId);
    const ms = Math.max(30, Math.min(600, this.settings.intervalSeconds || 60)) * 1000;
    this.intervalId = window.setInterval(() => { if (this.settings.enabled) void this.sync(); }, ms);
  }

  async onload() {
    this.settings = { ...defaults, ...await this.loadData() };
    this.loadDevice();
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('semantic-engine-status-bar');
    this.registerDomEvent(this.statusEl, 'click', () => void this.showStatus());
    this.setStatus('Ready');
    this.addSettingTab(new EngineSettings(this));
    this.addRibbonIcon('refresh-cw', 'Sync Semantic Engine', () => void this.sync(true));
    this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => void this.sync(true) });
    this.addCommand({ id: 'show-status', name: 'Show sync status', callback: () => void this.showStatus() });
    this.addCommand({ id: 'resolve-local', name: 'Resolve current note conflict: keep this device copy', callback: () => void this.resolve('local') });
    this.addCommand({ id: 'resolve-remote', name: 'Resolve current note conflict: use cloud copy', callback: () => void this.resolve('remote') });
    this.registerObsidianProtocolHandler('semantic-engine-setup', params => {
      try {
        const origin = endpoint((params.server || '').trim());
        const token = (params.token || '').trim();
        if (token.length < 32) throw new Error('The pairing link is missing a valid device token.');
        new PairingModal(this, origin, token).open();
      } catch (e) {
        new Notice(e instanceof Error ? e.message : 'Invalid Semantic Engine pairing link.', 7000);
      }
    });
    this.registerEvent(this.app.vault.on('create', () => this.schedule()));
    this.registerEvent(this.app.vault.on('modify', () => this.schedule()));
    this.registerEvent(this.app.vault.on('delete', file => {
      if (!this.suppress.has(file.path)) {
        const deleted = Object.keys(this.state.files).filter(p => p === file.path || p.startsWith(file.path + '/'));
        if (deleted.length) {
          this.state.deleted = [...new Set([...this.state.deleted, ...deleted])];
          void this.checkpoint();
        }
        const deletedAtt = Object.keys(this.attachmentState.files).filter(p => p === file.path || p.startsWith(file.path + '/'));
        if (deletedAtt.length) {
          this.attachmentState.deleted = [...new Set([...this.attachmentState.deleted, ...deletedAtt])];
          void this.checkpointAttachments();
        }
      }
      this.schedule();
    }));
    this.registerEvent(this.app.vault.on('rename', (file, old) => {
      if (!this.suppress.has(old)) {
        const deleted = Object.keys(this.state.files).filter(p => p === old || p.startsWith(old + '/'));
        if (deleted.length) {
          this.state.deleted = [...new Set([...this.state.deleted, ...deleted])];
          void this.checkpoint();
        }
        const deletedAtt = Object.keys(this.attachmentState.files).filter(p => p === old || p.startsWith(old + '/'));
        if (deletedAtt.length) {
          this.attachmentState.deleted = [...new Set([...this.attachmentState.deleted, ...deletedAtt])];
          void this.checkpointAttachments();
        }
      }
      this.schedule();
    }));
    this.resetInterval();
    this.registerDomEvent(document, 'visibilitychange', () => { if (document.visibilityState === 'visible') this.schedule(); });
    this.registerDomEvent(window, 'online', () => this.schedule());
    this.registerDomEvent(window, 'beforeunload', e => {
      if (this.busy) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    this.app.workspace.onLayoutReady(() => this.schedule());
  }

  onunload() {
    if (this.timer) window.clearTimeout(this.timer);
    if (this.intervalId) window.clearInterval(this.intervalId);
  }

  private schedule() {
    if (!this.settings.enabled) return;
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.sync(), 2500);
  }

  private setStatus(text: string) {
    this.status = text;
    this.statusEl?.setText(`Semantic Engine: ${text}`);
    const tip = this.lastError ? `${text} (${this.lastError})` : this.lastSyncAt ? `${text} — last sync ${this.lastSyncAt}` : text;
    this.statusEl?.setAttr('aria-label', tip);
  }

  async saveSettings() { await this.saveData(this.settings); }

  async setServer(value: string) {
    if (this.busy) throw new Error('Wait until sync finishes before changing the server.');
    const next = value.trim() ? endpoint(value.trim()) : '';
    if (next === this.settings.server) return;
    this.settings.server = next;
    this.settings.enabled = false;
    this.loadDevice();
    await this.saveSettings();
  }

  async setIntervalSeconds(seconds: number) {
    this.settings.intervalSeconds = Math.max(30, Math.min(600, Math.round(seconds) || 60));
    await this.saveSettings();
    this.resetInterval();
  }

  saveToken(value: string) {
    this.token = value.trim();
    this.app.saveLocalStorage(this.stateKey() + ':token', this.token);
  }

  private async api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const base = endpoint(this.settings.server);
    if (this.token.length < 32) throw new Error('Add the device sync token in plugin settings.');
    const result = await requestUrl({
      url: base + path,
      method,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      throw: false,
    });
    if (result.status >= 400) {
      let error = result.status === 401
        ? 'Device sync token was rejected. Check plugin settings.'
        : result.status === 429 || result.status >= 500
          ? 'Cloudflare server is temporarily busy or unreachable. Your notes remain safe on this device.'
          : 'Server request failed. Changes remain on this device.';
      try { error = result.json?.error || error; } catch {}
      throw new HttpError(result.status, error);
    }
    let parsed: unknown;
    try { parsed = result.json; } catch {
      throw new HttpError(502, 'Wi-Fi sign-in page or proxy intercepted the connection. Your notes remain safe on this device.');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new HttpError(502, 'Unexpected server response. Your notes remain safe on this device.');
    }
    return parsed as T;
  }

  async testConnection(): Promise<string> {
    const base = endpoint(this.settings.server);
    const healthRes = await requestUrl({ url: base + '/health', method: 'GET', throw: false });
    if (healthRes.status !== 200) throw new Error(`Server health check failed (${healthRes.status}).`);
    const health = healthRes.json as { version?: string };
    const config = await this.api<{ backend: string; excluded_prefixes: string[]; delivery_receipts?: boolean }>('/api/config');
    const status = await this.api<CloudStatus>('/api/status');
    const indexed = status.sync ? `${status.sync.indexed_notes ?? 0}/${status.sync.source_notes ?? 0} notes indexed` : 'mirror ready';
    const excl = config.excluded_prefixes?.length ? config.excluded_prefixes.join(', ') : 'none';
    return `Connected to v${health.version || '?'} (${config.backend.toUpperCase()}, ${indexed}, excluded: ${excl}).`;
  }

  private remote(): RemoteVault {
    return {
      list: async () => {
        const res = await this.api<{ notes?: RemoteNote[] }>('/api/notes');
        if (!Array.isArray(res.notes)) throw new HttpError(502, 'Unexpected inventory response (check Wi-Fi connection).');
        return res.notes;
      },
      read: async path => {
        const res = await this.api<NoteContent>('/api/note?path=' + encodeURIComponent(path));
        if (typeof res.content !== 'string' || typeof res.sha !== 'string') throw new HttpError(502, 'Incomplete note download. Will retry automatically.');
        return res;
      },
      write: (path, content, sha) => this.api<RemoteNote>('/api/note', 'PUT', { path, content, expected_sha: sha }),
      remove: async (path, sha) => { await this.api('/api/note', 'DELETE', { path, expected_sha: sha }); },
    };
  }

  private remoteBinary(): RemoteBinaryVault {
    const base = endpoint(this.settings.server);
    return {
      list: async () => {
        const res = await this.api<{ attachments?: RemoteAttachment[] }>('/api/attachments');
        if (!Array.isArray(res.attachments)) throw new HttpError(502, 'Unexpected attachments response.');
        return res.attachments;
      },
      read: async path => {
        const res = await requestUrl({
          url: base + '/api/attachment?path=' + encodeURIComponent(path),
          method: 'GET',
          headers: { Authorization: `Bearer ${this.token}` },
          throw: false,
        });
        if (res.status >= 400) throw new HttpError(res.status, 'Could not download attachment.');
        const sha = res.headers['x-attachment-sha'] || res.headers['X-Attachment-Sha'] || '';
        return { sha, data: res.arrayBuffer };
      },
      write: async (path, data, mime, expectedSha) => {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': mime,
        };
        if (expectedSha) headers['X-Expected-Sha'] = expectedSha;
        const res = await requestUrl({
          url: base + '/api/attachment?path=' + encodeURIComponent(path),
          method: 'PUT',
          headers,
          body: data,
          throw: false,
        });
        if (res.status >= 400) {
          let error = 'Could not upload attachment.';
          try { error = res.json?.error || error; } catch {}
          throw new HttpError(res.status, error);
        }
        return res.json as RemoteAttachment;
      },
      remove: async (path, expectedSha) => {
        await this.api('/api/attachment', 'DELETE', { path, expected_sha: expectedSha });
      },
    };
  }

  private localBinary(): LocalBinaryVault {
    return {
      paths: async () => this.app.vault.getFiles().map(f => f.path).filter(p => includedAttachment(p, this.excluded)),
      readBinary: async path => {
        const f = this.app.vault.getAbstractFileByPath(path);
        return f instanceof TFile ? this.app.vault.readBinary(f) : null;
      },
      writeBinary: async (path, data, expectedSha) => {
        this.suppress.add(path);
        try {
          const f = this.app.vault.getAbstractFileByPath(path);
          if (expectedSha === null) {
            if (f) throw new Error('A local image or file appeared during sync. Retry to compare both copies.');
            await this.folders(path);
            await this.app.vault.createBinary(normalizePath(path), data);
          } else if (f instanceof TFile) {
            if (expectedSha) {
              const current = await this.app.vault.readBinary(f);
              if ((await digestBytes(current)) !== expectedSha) {
                throw new Error('The local image or file changed during sync. Retry.');
              }
            }
            await this.app.vault.modifyBinary(f, data);
          } else {
            await this.folders(path);
            await this.app.vault.createBinary(normalizePath(path), data);
          }
        } finally { this.suppress.delete(path); }
      },
      trash: async (path, expectedSha) => {
        const f = this.app.vault.getAbstractFileByPath(path);
        if (!(f instanceof TFile)) return;
        if (expectedSha) {
          const current = await this.app.vault.readBinary(f);
          if ((await digestBytes(current)) !== expectedSha) {
            throw new Error('The local image or file changed during sync. Kept safely.');
          }
        }
        this.suppress.add(path);
        try { await this.app.vault.trash(f, false); } finally { this.suppress.delete(path); }
      },
      conflictBinary: async (path, data, sha) => {
        const copy = attachmentConflictPath(path, sha);
        if (!this.app.vault.getAbstractFileByPath(copy)) {
          await this.folders(copy);
          await this.app.vault.createBinary(normalizePath(copy), data);
        }
      },
    };
  }

  private async acknowledgeDeliveries() {
    const device = this.deviceId();
    const cacheKey = this.stateKey() + ':receipts';
    const rawSent = this.app.loadLocalStorage(cacheKey);
    const sent = (rawSent && typeof rawSent === 'object' ? rawSent : {}) as Record<string, string>;
    const activeIds = new Set<string>();
    let offset: number | null = 0, ackFailures = 0;
    do {
      const page: { deliveries?: Delivery[]; next_offset?: number | null } = await this.api('/api/deliveries?offset=' + offset);
      if (!Array.isArray(page.deliveries)) throw new HttpError(502, 'Unexpected delivery queue response.');
      for (const item of page.deliveries) {
        activeIds.add(item.id);
        if (sent[item.id] === 'applied') continue;
        const status = await deliveryReceipt(this.local(), this.state, item);
        if (!status || sent[item.id] === status) continue;
        try {
          await this.api('/api/ack', 'POST', { operation_id: item.id, device_id: device, sha: item.sha, status });
          sent[item.id] = status;
          this.app.saveLocalStorage(cacheKey, sent);
        } catch { ackFailures++; }
      }
      offset = page.next_offset ?? null;
    } while (offset !== null);
    // Prune superseded operation IDs so mobile localStorage stays bounded.
    let pruned = false;
    for (const id of Object.keys(sent)) {
      if (!activeIds.has(id)) { delete sent[id]; pruned = true; }
    }
    if (pruned) this.app.saveLocalStorage(cacheKey, sent);
    return ackFailures;
  }

  private async folders(path: string) {
    const parts = path.split('/'); parts.pop(); let prefix = '';
    for (const p of parts) {
      prefix = prefix ? prefix + '/' + p : p;
      if (!this.app.vault.getAbstractFileByPath(prefix)) {
        try { await this.app.vault.createFolder(prefix); } catch (e) { if (!this.app.vault.getAbstractFileByPath(prefix)) throw e; }
      }
    }
  }

  private local(): LocalVault {
    return {
      paths: async () => this.app.vault.getMarkdownFiles().map(f => f.path).filter(p => included(p, this.excluded)),
      read: async path => { const f = this.app.vault.getAbstractFileByPath(path); return f instanceof TFile ? this.app.vault.read(f) : null; },
      replace: async (path, content, expected) => {
        this.suppress.add(path);
        try {
          const file = this.app.vault.getAbstractFileByPath(path);
          if (expected === null) {
            if (file) throw new Error('A local note appeared during sync. Retry to compare both copies.');
            await this.folders(path);
            await this.app.vault.create(normalizePath(path), content);
          } else {
            if (!(file instanceof TFile)) throw new Error('The local note moved during sync.');
            await this.app.vault.process(file, current => {
              if (current !== expected) throw new Error('The local note changed during sync. Retry.');
              return content;
            });
          }
        } finally { this.suppress.delete(path); }
      },
      trash: async (path, expected) => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile)) return;
        // Never remove a newer local edit. Obsidian's vault trash retains the removed file.
        if (await this.app.vault.read(file) !== expected) throw new Error('The local note changed during sync.');
        this.suppress.add(path);
        try { await this.app.vault.trash(file, false); } finally { this.suppress.delete(path); }
      },
      conflict: async (path, content, sha) => {
        const copy = `${CONFLICT_FOLDER}/${path.replace(/\.md$/i, '')}.remote-${sha.slice(0, 12)}.md`;
        if (!this.app.vault.getAbstractFileByPath(copy)) {
          await this.folders(copy);
          await this.app.vault.create(copy, content);
        }
      },
    };
  }

  async sync(notify = false) {
    if (this.busy) { this.rerun = true; return; }
    if (!this.settings.enabled) {
      if (notify) new Notice('Enable sync in Semantic Engine settings after reviewing the server and exclusions.');
      return;
    }
    this.busy = true;
    this.syncProgress = null;
    this.setStatus('Syncing (keep Obsidian open)');
    let progressNotice: Notice | null = null;
    let lastNoticeAt = 0;
    try {
      const config = await this.api<{ excluded_prefixes?: string[]; delivery_receipts?: boolean; attachments?: boolean }>('/api/config');
      if (!Array.isArray(config.excluded_prefixes)) throw new HttpError(502, 'Unexpected configuration response (check Wi-Fi sign-in). Your notes remain safe on this device.');
      this.excluded = config.excluded_prefixes;
      const result = await syncVault(
        this.local(),
        this.remote(),
        this.state,
        () => this.checkpoint(),
        this.excluded,
        progress => {
          this.syncProgress = progress;
          const moved = progress.pushed + progress.pulled + progress.deleted;
          const now = Date.now();
          if (now - lastNoticeAt < 400 && moved > 1) return;
          lastNoticeAt = now;
          this.setStatus(`Syncing ${progress.done}/${progress.total} (do not quit)`);
          if (moved >= 3) {
            const msg = `Semantic Engine: Syncing (${progress.pushed} up, ${progress.pulled} down, ${progress.done}/${progress.total})… Please do not quit Obsidian until sync finishes.`;
            if (!progressNotice) progressNotice = new Notice(msg, 0);
            else progressNotice.setMessage?.(msg);
          }
        }
      );
      let attPushed = 0, attPulled = 0, attDeleted = 0, attConflicts = 0, attTransient = 0;
      if (config.attachments) {
        const attRes = await syncAttachments(this.localBinary(), this.remoteBinary(), this.attachmentState, () => this.checkpointAttachments(), this.excluded);
        attPushed = attRes.pushed; attPulled = attRes.pulled; attDeleted = attRes.deleted;
        attConflicts = attRes.conflicts.length; attTransient = attRes.transient.length;
      }
      if (result.pushed || result.deleted || attPushed || attDeleted) await this.api('/api/sync', 'POST', {});
      let receiptPending = false;
      if (config.delivery_receipts) {
        try { receiptPending = (await this.acknowledgeDeliveries()) > 0; } catch { receiptPending = true; }
      }
      const totalConflicts = result.conflicts.length + attConflicts;
      const totalTransient = result.transient.length + attTransient;
      this.lastSyncAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      this.lastError = totalTransient ? `${totalTransient} item(s) waiting for stable connection.` : null;
      this.setStatus(
        totalConflicts
          ? `${totalConflicts} notes need attention`
          : totalTransient
            ? 'Waiting for connection (saved locally)'
            : receiptPending
              ? 'Synced (receipts pending)'
              : 'Synced'
      );
      if (notify || totalConflicts) {
        const retryNote = totalTransient ? ` ${totalTransient} queued for retry.` : '';
        const attNote = attPushed || attPulled || attDeleted ? ` Files: ${attPushed} up, ${attPulled} down.` : '';
        new Notice(`Semantic Engine: ${result.pushed} uploaded, ${result.pulled} downloaded, ${result.deleted} deleted.${attNote} ${totalConflicts} items need attention.${retryNote}`);
      }
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : 'Sync failed.';
      this.setStatus('Offline or needs attention');
      if (notify) new Notice(this.lastError);
    } finally {
      (progressNotice as Notice | null)?.hide?.();
      this.busy = false;
      this.syncProgress = null;
      if (this.rerun) { this.rerun = false; this.schedule(); }
    }
  }

  async showStatus() {
    const modal = new StatusModal(this);
    modal.open();
  }

  async fetchCloudStatus(): Promise<CloudStatus> {
    return this.api<CloudStatus>('/api/status');
  }

  async checkForPluginUpdate(): Promise<UpdateCheckResult> {
    return checkLatestPluginRelease(async url => {
      const res = await requestUrl({ url, method: 'GET', throw: false, headers: { Accept: 'application/vnd.github+json' } });
      return { status: res.status, text: res.text };
    });
  }

  async installPluginUpdate(check: UpdateCheckResult): Promise<string> {
    if (!check.latest) throw new Error('No release information available.');
    const pluginDir = this.manifest.dir || `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    const adapter = this.app.vault.adapter;
    const result = await applyPluginUpdate(
      check.latest,
      pluginDir,
      {
        exists: p => adapter.exists(p),
        read: p => adapter.read(p),
        write: (p, d) => adapter.write(p, d),
        mkdir: p => adapter.mkdir(p),
      },
      async url => {
        const res = await requestUrl({ url, method: 'GET', throw: false });
        return { status: res.status, text: res.text };
      }
    );
    return `Updated plugin to v${result.version} (previous version backed up). Reload Obsidian to activate.`;
  }

  async resolve(choice: 'local' | 'remote') {
    const file = this.app.workspace.getActiveFile();
    if (!file) { new Notice('Open a conflicting note or its copy in Semantic Engine Conflicts first.'); return; }
    const target = this.state.conflicts[file.path] ? file.path : conflictSourcePath(file.path);
    if (!target || !this.state.conflicts[target]) { new Notice('Open a conflicting note or its copy in Semantic Engine Conflicts first.'); return; }
    await this.resolvePath(target, choice);
  }

  async resolvePath(path: string, choice: 'local' | 'remote' | 'delete-remote'): Promise<boolean> {
    if (!this.state.conflicts[path]) { new Notice('No active conflict found for this note.'); return false; }
    if (this.busy) { new Notice('Wait for sync to finish.'); return false; }
    this.busy = true;
    try {
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) {
        const local = await this.app.vault.read(existing);
        let remote: NoteContent | null = null;
        try { remote = await this.remote().read(path); } catch (e) {
          if (!(e instanceof HttpError && e.status === 404)) throw e;
        }
        if (!remote) {
          if (choice === 'local') {
            const saved = await this.remote().write(path, local, null);
            this.state.files[path] = { sha: saved.sha, hash: await digest(local) };
            this.state.deleted = this.state.deleted.filter(p => p !== path);
            delete this.state.conflicts[path];
            await this.checkpoint();
            await this.api('/api/sync', 'POST', {});
            new Notice('Local note restored to the cloud.');
            return true;
          }
          // choice === 'remote' when deleted in cloud: keep a backup copy then trash local note.
          await this.local().conflict(path, local, await digest(local));
          await this.local().trash(path, local);
          delete this.state.files[path];
          this.state.deleted = this.state.deleted.filter(p => p !== path);
          delete this.state.conflicts[path];
          await this.checkpoint();
          new Notice('Accepted cloud deletion (local backup kept in Semantic Engine Conflicts).');
          return true;
        }
        // Save both versions before explicitly resolving the conflict.
        await this.local().conflict(path, remote.content, remote.sha);
        if (choice === 'remote') {
          await this.local().conflict(path, local, await digest(local));
          await this.local().replace(path, remote.content, local);
        }
        this.state.files[path] = { sha: remote.sha, hash: await digest(remote.content) };
        this.state.deleted = this.state.deleted.filter(p => p !== path);
        delete this.state.conflicts[path];
        await this.checkpoint();
        new Notice(choice === 'local' ? 'Conflict resolved. Sync will upload this device copy.' : 'Cloud copy restored.');
        return true;
      }
      // Local file is missing (e.g. deleted locally while edited in cloud).
      const remote = await this.remote().read(path);
      await this.local().conflict(path, remote.content, remote.sha);
      if (choice === 'delete-remote') {
        await this.remote().remove(path, remote.sha);
        delete this.state.files[path];
        this.state.deleted = this.state.deleted.filter(p => p !== path);
        delete this.state.conflicts[path];
        await this.checkpoint();
        await this.api('/api/sync', 'POST', {});
        new Notice('Deleted note from cloud (cloud copy saved in Semantic Engine Conflicts).');
        return true;
      }
      await this.local().replace(path, remote.content, null);
      this.state.files[path] = { sha: remote.sha, hash: await digest(remote.content) };
      this.state.deleted = this.state.deleted.filter(p => p !== path);
      delete this.state.conflicts[path];
      await this.checkpoint();
      new Notice('Cloud copy restored to this device.');
      return true;
    } catch (e) {
      new Notice(e instanceof Error ? e.message : 'Could not resolve conflict.');
      return false;
    } finally {
      this.busy = false;
      this.schedule();
    }
  }

  async resolveAttachmentPath(path: string, choice: 'local' | 'remote'): Promise<boolean> {
    this.attachmentState.conflicts ??= {};
    if (!this.attachmentState.conflicts[path]) return false;
    if (this.busy) { new Notice('Wait for sync to finish.'); return false; }
    this.busy = true;
    try {
      const f = this.app.vault.getAbstractFileByPath(path);
      const meta = attachmentMeta(path);
      if (!meta) throw new Error('Unsupported attachment type.');
      let remoteFile: { sha: string; data: ArrayBuffer } | null = null;
      try { remoteFile = await this.remoteBinary().read(path); } catch (e) {
        if (!(e instanceof HttpError && e.status === 404)) throw e;
      }
      if (f instanceof TFile) {
        const localBytes = await this.app.vault.readBinary(f);
        const localSha = await digestBytes(localBytes);
        if (remoteFile) await this.localBinary().conflictBinary(path, remoteFile.data, remoteFile.sha);
        if (choice === 'local') {
          const saved = await this.remoteBinary().write(path, localBytes, meta.mime, remoteFile ? remoteFile.sha : null);
          this.attachmentState.files[path] = { sha: saved.sha, size: saved.size };
          this.attachmentState.deleted = this.attachmentState.deleted.filter(p => p !== path);
          delete this.attachmentState.conflicts[path];
          await this.checkpointAttachments();
          await this.api('/api/sync', 'POST', {});
          new Notice('Kept this device copy and uploaded safely.');
          return true;
        }
        await this.localBinary().conflictBinary(path, localBytes, localSha);
        if (remoteFile) {
          await this.localBinary().writeBinary(path, remoteFile.data, localSha);
          this.attachmentState.files[path] = { sha: remoteFile.sha, size: remoteFile.data.byteLength };
        } else {
          await this.localBinary().trash(path, localSha);
          delete this.attachmentState.files[path];
        }
        this.attachmentState.deleted = this.attachmentState.deleted.filter(p => p !== path);
        delete this.attachmentState.conflicts[path];
        await this.checkpointAttachments();
        new Notice('Applied cloud copy (local backup kept in Semantic Engine Conflicts).');
        return true;
      }
      if (remoteFile) {
        await this.localBinary().writeBinary(path, remoteFile.data, null);
        this.attachmentState.files[path] = { sha: remoteFile.sha, size: remoteFile.data.byteLength };
        this.attachmentState.deleted = this.attachmentState.deleted.filter(p => p !== path);
        delete this.attachmentState.conflicts[path];
        await this.checkpointAttachments();
        new Notice('Restored cloud image/file to this device.');
        return true;
      }
      delete this.attachmentState.conflicts[path];
      await this.checkpointAttachments();
      return true;
    } catch (e) {
      new Notice(e instanceof Error ? e.message : 'Could not resolve attachment conflict.');
      return false;
    } finally {
      this.busy = false;
      this.schedule();
    }
  }
}

class StatusModal extends Modal {
  constructor(private plugin: SemanticEnginePlugin) { super(plugin.app); }

  onOpen() { void this.render(); }

  async render() {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText('Semantic Engine');

    const summary = contentEl.createDiv({ cls: 'semantic-engine-card' });
    summary.createEl('p', { text: `Status: ${this.plugin.status}`, cls: 'semantic-engine-strong' });
    if (this.plugin.busy) {
      const p = this.plugin.syncProgress;
      summary.createEl('p', {
        text: p
          ? `Sync in progress (${p.done}/${p.total} checked, ${p.pushed} uploaded, ${p.pulled} downloaded). Keep Obsidian open until finished.`
          : 'Sync in progress. Keep Obsidian open until finished.',
        cls: 'semantic-engine-error',
      });
    }
    if (this.plugin.lastSyncAt) summary.createEl('p', { text: `Last sync: ${this.plugin.lastSyncAt}`, cls: 'semantic-engine-muted' });
    if (this.plugin.lastError) summary.createEl('p', { text: `Last error: ${this.plugin.lastError}`, cls: 'semantic-engine-error' });
    summary.createEl('p', { text: `Plugin v${APP_VERSION} · Device ${this.plugin.deviceId().slice(0, 8)}`, cls: 'semantic-engine-muted' });

    const actions = contentEl.createDiv({ cls: 'semantic-engine-actions' });
    const syncBtn = actions.createEl('button', { text: this.plugin.busy ? 'Syncing…' : 'Sync now', cls: 'mod-cta' });
    syncBtn.disabled = this.plugin.busy;
    syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true;
      syncBtn.setText('Syncing…');
      await this.plugin.sync(true);
      await this.render();
    });

    const conflicts = Object.entries(this.plugin.state.conflicts);
    if (conflicts.length) {
      contentEl.createEl('h3', { text: `Notes needing attention (${conflicts.length})` });
      for (const [path, reason] of conflicts) {
        const card = contentEl.createDiv({ cls: 'semantic-engine-card' });
        card.createEl('p', { text: path, cls: 'semantic-engine-strong' });
        card.createEl('p', { text: reason, cls: 'semantic-engine-muted' });
        const row = card.createDiv({ cls: 'semantic-engine-actions' });
        const localExists = this.app.vault.getAbstractFileByPath(path) instanceof TFile;
        if (localExists) {
          const openBtn = row.createEl('button', { text: 'Open' });
          openBtn.addEventListener('click', () => {
            const f = this.app.vault.getAbstractFileByPath(path);
            if (f instanceof TFile) { void this.app.workspace.getLeaf(false).openFile(f); this.close(); }
          });
          const localBtn = row.createEl('button', { text: 'Keep this device' });
          localBtn.addEventListener('click', async () => { if (await this.plugin.resolvePath(path, 'local')) await this.render(); });
          const remoteBtn = row.createEl('button', { text: 'Use cloud copy' });
          remoteBtn.addEventListener('click', async () => { if (await this.plugin.resolvePath(path, 'remote')) await this.render(); });
        } else {
          const restoreBtn = row.createEl('button', { text: 'Restore cloud copy', cls: 'mod-cta' });
          restoreBtn.addEventListener('click', async () => { if (await this.plugin.resolvePath(path, 'remote')) await this.render(); });
          const delBtn = row.createEl('button', { text: 'Delete from cloud', cls: 'mod-warning' });
          delBtn.addEventListener('click', async () => { if (await this.plugin.resolvePath(path, 'delete-remote')) await this.render(); });
        }
      }
    }

    const attConflicts = Object.entries(this.plugin.attachmentState.conflicts || {});
    if (attConflicts.length) {
      contentEl.createEl('h3', { text: `Images & files needing attention (${attConflicts.length})` });
      for (const [path, reason] of attConflicts) {
        const card = contentEl.createDiv({ cls: 'semantic-engine-card' });
        card.createEl('p', { text: path, cls: 'semantic-engine-strong' });
        card.createEl('p', { text: reason, cls: 'semantic-engine-muted' });
        const row = card.createDiv({ cls: 'semantic-engine-actions' });
        const localExists = this.app.vault.getAbstractFileByPath(path) instanceof TFile;
        if (localExists) {
          const openBtn = row.createEl('button', { text: 'Open' });
          openBtn.addEventListener('click', () => {
            const f = this.app.vault.getAbstractFileByPath(path);
            if (f instanceof TFile) { void this.app.workspace.getLeaf(false).openFile(f); this.close(); }
          });
          const localBtn = row.createEl('button', { text: 'Keep this device' });
          localBtn.addEventListener('click', async () => { if (await this.plugin.resolveAttachmentPath(path, 'local')) await this.render(); });
          const remoteBtn = row.createEl('button', { text: 'Use cloud copy' });
          remoteBtn.addEventListener('click', async () => { if (await this.plugin.resolveAttachmentPath(path, 'remote')) await this.render(); });
        } else {
          const restoreBtn = row.createEl('button', { text: 'Restore cloud copy', cls: 'mod-cta' });
          restoreBtn.addEventListener('click', async () => { if (await this.plugin.resolveAttachmentPath(path, 'remote')) await this.render(); });
        }
      }
    }

    const cloudEl = contentEl.createDiv({ cls: 'semantic-engine-card' });
    cloudEl.createEl('p', { text: 'Checking cloud mirror…', cls: 'semantic-engine-muted' });
    try {
      const cloud = await this.plugin.fetchCloudStatus();
      cloudEl.empty();
      const s = cloud.sync;
      const errCount = cloud.errors?.length || 0;
      cloudEl.createEl('p', {
        text: s ? `Cloud index: ${s.indexed_notes ?? 0} / ${s.source_notes ?? 0} notes indexed (${errCount} errors)` : 'Cloud mirror connected.',
        cls: 'semantic-engine-strong',
      });
      if (cloud.last_complete?.at) cloudEl.createEl('p', { text: `Last complete index: ${cloud.last_complete.at}`, cls: 'semantic-engine-muted' });
      if (cloud.last_error?.message) cloudEl.createEl('p', { text: `Cloud error: ${cloud.last_error.message}`, cls: 'semantic-engine-error' });
      const details = cloudEl.createEl('details');
      details.createEl('summary', { text: 'Technical details' });
      details.createEl('pre', { text: JSON.stringify(cloud, null, 2), cls: 'semantic-engine-status' });
    } catch (e) {
      cloudEl.empty();
      cloudEl.createEl('p', { text: e instanceof Error ? e.message : 'Cloud status unavailable.', cls: 'semantic-engine-muted' });
    }
  }
}

class EngineSettings extends PluginSettingTab {
  constructor(private plugin: SemanticEnginePlugin) { super(plugin.app, plugin); }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: `Semantic Engine v${APP_VERSION}` });
    containerEl.createEl('p', { text: 'Keep your notes, photos and PDFs synced across your own devices and privately searchable by ChatGPT. Everything stays inside your own Cloudflare account; nothing is sent until you turn on sync.' });

    new Setting(containerEl)
      .setName('Private server address')
      .setDesc('The HTTPS link from your setup wizard (usually filled automatically when you pair).')
      .addText(t => {
        t.setValue(this.plugin.settings.server).setPlaceholder('https://your-notes.workers.dev');
        t.inputEl.addEventListener('blur', () => {
          void this.plugin.setServer(t.getValue()).catch(e => {
            if (t.getValue().trim()) new Notice(e instanceof Error ? e.message : 'Invalid server address.');
          });
        });
      });

    new Setting(containerEl)
      .setName('Device key')
      .setDesc('Stored privately on this device only (filled automatically when you pair by link or QR code).')
      .addText(t => { t.inputEl.type = 'password'; t.setValue(this.plugin.token).onChange(v => this.plugin.saveToken(v)); });

    new Setting(containerEl)
      .setName('Test connection')
      .setDesc('Checks that this device can reach your private server without changing any notes.')
      .addButton(b => b.setButtonText('Test').onClick(async () => {
        b.setDisabled(true); b.setButtonText('Testing…');
        try { new Notice(await this.plugin.testConnection(), 7000); }
        catch (e) { new Notice(e instanceof Error ? e.message : 'Connection failed.', 7000); }
        finally { b.setDisabled(false); b.setButtonText('Test'); }
      }));

    new Setting(containerEl)
      .setName('Enable sync')
      .setDesc('Syncs notes, photos and PDFs (up to 10 MB each). Keep Obsidian open briefly on iPhone after heavy edits so sync finishes.')
      .addToggle(t => t.setValue(this.plugin.settings.enabled).onChange(async v => {
        this.plugin.settings.enabled = v;
        await this.plugin.saveSettings();
        if (v) void this.plugin.sync(true);
      }));

    new Setting(containerEl).setName('Sync now').addButton(b => b.setButtonText('Sync').onClick(() => void this.plugin.sync(true)));
    new Setting(containerEl).setName('Status and conflicts').addButton(b => b.setButtonText('Show status').onClick(() => void this.plugin.showStatus()));

    containerEl.createEl('h3', { text: 'Updates & Guided Setup' });
    const updateStatusEl = containerEl.createEl('p', {
      text: `Installed version: v${APP_VERSION} (stable channel). No note data is sent when checking for updates.`,
      cls: 'semantic-engine-muted',
    });
    const changelogEl = containerEl.createEl('pre', { cls: 'semantic-engine-status' });
    changelogEl.style.display = 'none';
    let lastCheck: UpdateCheckResult | null = null;

    const updateSetting = new Setting(containerEl)
      .setName('Check for plugin updates')
      .setDesc('Verifies file checksums, backs up your current plugin first, and rolls back automatically if anything fails.')
      .addButton(b => b.setButtonText('Check now').onClick(async () => {
        b.setDisabled(true); b.setButtonText('Checking…');
        try {
          lastCheck = await this.plugin.checkForPluginUpdate();
          if (!lastCheck.latest) {
            updateStatusEl.setText(`Installed: v${APP_VERSION}. Could not reach GitHub Releases right now.`);
          } else if (lastCheck.updateAvailable) {
            updateStatusEl.setText(`Update available: v${lastCheck.latest.version} (installed: v${APP_VERSION}).`);
            changelogEl.setText(lastCheck.latest.changelog);
            changelogEl.style.display = 'block';
          } else {
            updateStatusEl.setText(`Up to date on v${APP_VERSION} (latest stable: v${lastCheck.latest.version}).`);
            changelogEl.setText(lastCheck.latest.changelog);
            changelogEl.style.display = 'block';
          }
        } catch (e) {
          new Notice(e instanceof Error ? e.message : 'Update check failed.', 6000);
        } finally {
          b.setDisabled(false); b.setButtonText('Check now');
        }
      }))
      .addButton(b => b.setButtonText('Update plugin').onClick(async () => {
        b.setDisabled(true); b.setButtonText('Updating…');
        try {
          const check = lastCheck ?? await this.plugin.checkForPluginUpdate();
          if (!check.latest || !check.updateAvailable) {
            new Notice(`Plugin is already up to date (v${APP_VERSION}).`, 5000);
            return;
          }
          new Notice(await this.plugin.installPluginUpdate(check), 10000);
        } catch (e) {
          new Notice(e instanceof Error ? e.message : 'Plugin update failed.', 8000);
        } finally {
          b.setDisabled(false); b.setButtonText('Update plugin');
        }
      }));
    void updateSetting;

    if (this.plugin.settings.server) {
      new Setting(containerEl)
        .setName('Open browser setup wizard')
        .setDesc('Pair iPhone by QR code, bring in Apple Notes & photos, check server updates, or enable Support Mode.')
        .addButton(b => b.setButtonText('Open /setup').onClick(() => {
          window.open(`${this.plugin.settings.server}/setup`, '_blank', 'noopener');
        }));
    }

    const adv = containerEl.createEl('details', { cls: 'semantic-engine-advanced' });
    adv.createEl('summary', { text: 'Advanced settings & limits' });
    new Setting(adv)
      .setName('Auto-sync interval (seconds)')
      .setDesc('How often to check for changes while Obsidian is open (30 to 600 seconds).')
      .addText(t => {
        t.setValue(String(this.plugin.settings.intervalSeconds || 60)).setPlaceholder('60');
        t.inputEl.type = 'number';
        t.inputEl.addEventListener('blur', () => { void this.plugin.setIntervalSeconds(Number(t.getValue())); });
      });
    adv.createEl('p', { text: `Device ID: ${this.plugin.deviceId()}`, cls: 'semantic-engine-muted' });
    adv.createEl('p', { text: 'Do not run iCloud Drive, Dropbox or Obsidian Sync over this same vault folder. Videos, hidden folders, Private/, Templates/ and Semantic Engine Conflicts/ stay local only.', cls: 'semantic-engine-muted' });
  }
}

class PairingModal extends Modal {
  constructor(private plugin: SemanticEnginePlugin, private serverOrigin: string, private deviceToken: string) {
    super(plugin.app);
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText('Connect Semantic Engine');
    const card = contentEl.createDiv({ cls: 'semantic-engine-card' });
    card.createEl('p', { text: `Server: ${this.serverOrigin}`, cls: 'semantic-engine-strong' });
    card.createEl('p', { text: `Vault: ${this.app.vault.getName()}`, cls: 'semantic-engine-muted' });
    contentEl.createEl('p', { text: 'Only continue if you started this pairing from your own setup wizard. Markdown notes in this vault (outside excluded folders) will sync with this private Cloudflare server.' });
    const actions = contentEl.createDiv({ cls: 'semantic-engine-actions' });
    const connectBtn = actions.createEl('button', { text: 'Connect and start sync', cls: 'mod-cta' });
    connectBtn.addEventListener('click', async () => {
      connectBtn.disabled = true;
      try {
        await this.plugin.setServer(this.serverOrigin);
        this.plugin.saveToken(this.deviceToken);
        this.plugin.settings.enabled = true;
        await this.plugin.saveSettings();
        this.close();
        new Notice('Connected to Semantic Engine. Starting first sync…');
        void this.plugin.sync(true);
      } catch (e) {
        connectBtn.disabled = false;
        new Notice(e instanceof Error ? e.message : 'Could not apply pairing settings.');
      }
    });
    const cancelBtn = actions.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => this.close());
  }
}
