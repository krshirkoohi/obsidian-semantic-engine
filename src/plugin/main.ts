import { Notice, Plugin, PluginSettingTab, Setting, TFile, requestUrl, normalizePath, Modal } from 'obsidian';
import { APP_VERSION, CONFLICT_FOLDER, digest, endpoint, included, includedAttachment, HttpError, type NoteContent, type RemoteAttachment, type RemoteNote } from '../shared';
import { conflictSourcePath, emptyState, recordLocalDelete, recordLocalRename, syncVault, syncVaultDelta, sweepDeliveries, type DeliveryPage, type DeliveryQuery, type ReceiptMark, type DeltaRemoteVault, type LocalVault, type RemoteVault, type SyncProgress, type SyncState } from './sync';
import { loadPersistedState, savePersistedState } from './state-store';
import { attachmentConflictPath, emptyAttachmentState, syncAttachments, type AttachmentSyncState, type LocalBinaryVault, type RemoteBinaryVault } from './attachments';
import { applyPluginUpdate, checkLatestPluginRelease, type UpdateCheckResult } from './updater';

interface Settings { server: string; enabled: boolean; intervalSeconds: number }
interface CloudStatus {
  sync?: { source_notes?: number; indexed_notes?: number; remaining?: number; last_attempt?: string; complete?: boolean; quota_deferred?: boolean; next_retry_at?: string | null };
  last_complete?: { at?: string };
  last_error?: { message?: string; at?: string };
  errors?: { path: string; error: string }[];
  dead_letter_count?: number;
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
  lastSkippedAttachments: string[] = [];
  private rerun = false;
  private statusEl!: HTMLElement;
  private timer: number | undefined;
  private checkpointTimer: number | undefined;
  private attCheckpointTimer: number | undefined;
  private intervalId: number | undefined;
  private stateReady: Promise<void> = Promise.resolve();
  private suppress = new Set<string>();
  private excluded: string[] = [];

  private stateKey() { return `semantic-engine:${this.app.vault.getName()}:${this.settings.server}`; }

  deviceId(): string {
    const key = this.stateKey() + ':device-id';
    let id = this.app.loadLocalStorage(key) as string | null;
    if (!id) { id = crypto.randomUUID(); this.app.saveLocalStorage(key, id); }
    return id;
  }

  private legacyStore() {
    return {
      load: (k: string) => this.app.loadLocalStorage(k),
      save: (k: string, v: unknown) => this.app.saveLocalStorage(k, v),
    };
  }

  private hydrateState(raw: Partial<SyncState> | null) {
    this.state = {
      files: raw?.files && typeof raw.files === 'object' ? raw.files : {},
      deleted: Array.isArray(raw?.deleted) ? raw.deleted : [],
      conflicts: raw?.conflicts && typeof raw.conflicts === 'object' ? raw.conflicts : {},
      cursor: typeof raw?.cursor === 'number' ? raw.cursor : undefined,
      dirty: Array.isArray(raw?.dirty) ? raw.dirty : [],
      pendingRenames: raw?.pendingRenames && typeof raw.pendingRenames === 'object' ? raw.pendingRenames : {},
      lastFullReconcileAt: typeof raw?.lastFullReconcileAt === 'number' ? raw.lastFullReconcileAt : undefined,
    };
  }

  private loadDevice() {
    this.token = this.app.loadLocalStorage(this.stateKey() + ':token') || '';
    const raw = this.app.loadLocalStorage(this.stateKey() + ':state') as Partial<SyncState> | null;
    this.hydrateState(raw);
    const rawAtt = this.app.loadLocalStorage(this.stateKey() + ':attachments') as Partial<AttachmentSyncState> | null;
    this.attachmentState = {
      files: rawAtt?.files && typeof rawAtt.files === 'object' ? rawAtt.files : {},
      deleted: Array.isArray(rawAtt?.deleted) ? rawAtt.deleted : [],
    };
  }

  private async loadDeviceAsync() {
    const stored = await loadPersistedState<Partial<SyncState>>(this.stateKey() + ':state', this.legacyStore());
    if (stored) this.hydrateState(stored);
    const storedAtt = await loadPersistedState<Partial<AttachmentSyncState>>(this.stateKey() + ':attachments', this.legacyStore());
    if (storedAtt) {
      this.attachmentState = {
        files: storedAtt.files && typeof storedAtt.files === 'object' ? storedAtt.files : {},
        deleted: Array.isArray(storedAtt.deleted) ? storedAtt.deleted : [],
      };
    }
  }

  async checkpoint() { await savePersistedState(this.stateKey() + ':state', this.state, this.legacyStore()); }
  async checkpointAttachments() { await savePersistedState(this.stateKey() + ':attachments', this.attachmentState, this.legacyStore()); }

  private scheduleCheckpoint() {
    if (this.checkpointTimer) window.clearTimeout(this.checkpointTimer);
    this.checkpointTimer = window.setTimeout(() => {
      this.checkpointTimer = undefined;
      void this.checkpoint();
    }, 500);
  }

  private scheduleAttachmentCheckpoint() {
    if (this.attCheckpointTimer) window.clearTimeout(this.attCheckpointTimer);
    this.attCheckpointTimer = window.setTimeout(() => {
      this.attCheckpointTimer = undefined;
      void this.checkpointAttachments();
    }, 500);
  }

  private markDirty(path: string) {
    this.state.dirty ??= [];
    if (!this.state.dirty.includes(path)) this.state.dirty.push(path);
    this.scheduleCheckpoint();
  }

  private resetInterval() {
    if (this.intervalId) window.clearInterval(this.intervalId);
    const ms = Math.max(30, Math.min(600, this.settings.intervalSeconds || 60)) * 1000;
    this.intervalId = window.setInterval(() => { if (this.settings.enabled) void this.sync(); }, ms);
  }

  async onload() {
    this.settings = { ...defaults, ...await this.loadData() };
    this.loadDevice();
    // Never block Obsidian startup (especially iOS WKWebView) on IndexedDB open.
    this.stateReady = this.loadDeviceAsync().catch(() => {});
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
    this.resetInterval();
    this.registerDomEvent(document, 'visibilitychange', () => { if (document.visibilityState === 'visible') this.schedule(); });
    this.registerDomEvent(window, 'online', () => this.schedule());
    this.registerDomEvent(window, 'beforeunload', e => {
      if (this.busy) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
    // Register vault file events only after layout is ready so Obsidian's initial
    // file-indexing `create` storm (thousands of events on mobile) never triggers
    // dirty-marking or IndexedDB writes during vault open.
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on('create', file => {
        if (!this.suppress.has(file.path) && /\.md$/i.test(file.path)) {
          this.markDirty(file.path);
        }
        this.schedule();
      }));
      this.registerEvent(this.app.vault.on('modify', file => {
        if (!this.suppress.has(file.path) && /\.md$/i.test(file.path)) {
          this.markDirty(file.path);
        }
        this.schedule();
      }));
      this.registerEvent(this.app.vault.on('delete', file => {
        if (!this.suppress.has(file.path)) {
          if (recordLocalDelete(this.state, file.path)) {
            this.scheduleCheckpoint();
          }
          const deletedAtt = Object.keys(this.attachmentState.files).filter(p => p === file.path || p.startsWith(file.path + '/'));
          if (deletedAtt.length) {
            this.attachmentState.deleted = [...new Set([...this.attachmentState.deleted, ...deletedAtt])];
            this.scheduleAttachmentCheckpoint();
          }
        }
        this.schedule();
      }));
      this.registerEvent(this.app.vault.on('rename', (file, old) => {
        if (!this.suppress.has(old)) {
          const mdUnderNew = /\.md$/i.test(file.path)
            ? [file.path]
            : this.app.vault.getMarkdownFiles().map(f => f.path).filter(p => p === file.path || p.startsWith(file.path + '/'));
          if (recordLocalRename(this.state, old, file.path, mdUnderNew)) {
            this.scheduleCheckpoint();
          }
          const deletedAtt = Object.keys(this.attachmentState.files).filter(p => p === old || p.startsWith(old + '/'));
          if (deletedAtt.length) {
            this.attachmentState.deleted = [...new Set([...this.attachmentState.deleted, ...deletedAtt])];
            this.scheduleAttachmentCheckpoint();
          }
        }
        this.schedule();
      }));
      this.schedule();
    });
  }

  onunload() {
    if (this.timer) window.clearTimeout(this.timer);
    if (this.checkpointTimer) { window.clearTimeout(this.checkpointTimer); void this.checkpoint(); }
    if (this.attCheckpointTimer) { window.clearTimeout(this.attCheckpointTimer); void this.checkpointAttachments(); }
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
    this.stateReady = this.loadDeviceAsync().catch(() => {});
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
      stat: async path => {
        const f = this.app.vault.getAbstractFileByPath(path);
        return f instanceof TFile && f.stat ? { mtime: f.stat.mtime, size: f.stat.size } : null;
      },
      readBinary: async path => {
        const f = this.app.vault.getAbstractFileByPath(path);
        return f instanceof TFile ? this.app.vault.readBinary(f) : null;
      },
      writeBinary: async (path, data) => {
        this.suppress.add(path);
        try {
          const f = this.app.vault.getAbstractFileByPath(path);
          if (f instanceof TFile) {
            await this.app.vault.modifyBinary(f, data);
          } else {
            await this.folders(path);
            await this.app.vault.createBinary(normalizePath(path), data);
          }
        } finally { this.suppress.delete(path); }
      },
      trash: async path => {
        const f = this.app.vault.getAbstractFileByPath(path);
        if (!(f instanceof TFile)) return;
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
    const markKey = this.stateKey() + ':receipt-mark';
    const rawSent = this.app.loadLocalStorage(cacheKey);
    const sent = (rawSent && typeof rawSent === 'object' ? rawSent : {}) as Record<string, string>;
    const rawMark = this.app.loadLocalStorage(markKey) as ReceiptMark | null;
    const mark = rawMark && typeof rawMark === 'object' && Number.isInteger(rawMark.seq) && typeof rawMark.id === 'string' ? rawMark : null;
    const result = await sweepDeliveries({
      fetchPage: (q: DeliveryQuery) => this.api<DeliveryPage>('after' in q
        ? `/api/deliveries?after_seq=${q.after.seq}&after_id=${encodeURIComponent(q.after.id)}`
        : `/api/deliveries?offset=${q.offset}`),
      ack: async (item, status) => {
        await this.api('/api/ack', 'POST', { operation_id: item.id, device_id: device, sha: item.sha, status });
      },
      local: this.local(),
      state: this.state,
      sent,
      mark,
    });
    this.app.saveLocalStorage(cacheKey, result.sent);
    this.app.saveLocalStorage(markKey, result.mark);
    return result.ackFailures;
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
      stat: async path => { const f = this.app.vault.getAbstractFileByPath(path); return f instanceof TFile && f.stat ? { mtime: f.stat.mtime, size: f.stat.size } : null; },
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

  private remoteDelta(): DeltaRemoteVault {
    const base = endpoint(this.settings.server);
    return {
      delta: async (cursor, limit) => {
        if (this.token.length < 32) throw new Error('Add the device sync token in plugin settings.');
        const res = await requestUrl({
          url: `${base}/api/sync/delta?cursor=${cursor}&limit=${limit}`,
          method: 'GET',
          headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
          throw: false,
        });
        if (res.status === 410) {
          const data = res.json as { min_cursor?: number; head_seq?: number };
          return { expired: true, code: 'cursor_expired', min_cursor: data?.min_cursor ?? 0, head_seq: data?.head_seq ?? 0 };
        }
        if (res.status >= 400) throw new HttpError(res.status, res.json?.error || 'Delta sync failed.');
        return res.json;
      },
      snapshot: (afterPath, limit, snapshotSeq) => {
        const q = new URLSearchParams({ after_path: afterPath, limit: String(limit) });
        if (snapshotSeq !== undefined) q.set('snapshot_seq', String(snapshotSeq));
        return this.api('/api/sync/snapshot?' + q.toString());
      },
      push: operations => this.api('/api/sync/push', 'POST', { operations }),
      read: async path => {
        const res = await this.api<NoteContent>('/api/note?path=' + encodeURIComponent(path));
        if (typeof res.content !== 'string' || typeof res.sha !== 'string') throw new HttpError(502, 'Incomplete note download. Will retry automatically.');
        return res;
      },
      setCursor: async (deviceId, ackSeq) => {
        await this.api('/api/sync/cursor', 'POST', { device_id: deviceId, ack_seq: ackSeq });
      },
    };
  }

  pendingLocalChanges(): number {
    return (this.state.dirty?.length || 0) + (this.state.deleted?.length || 0) + Object.keys(this.state.pendingRenames || {}).length;
  }

  async sync(notify = false) {
    await this.stateReady;
    if (this.busy) { this.rerun = true; return; }
    if (!this.settings.enabled) {
      if (notify) new Notice('Enable sync in Semantic Engine settings after reviewing the server and exclusions.');
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const queued = this.pendingLocalChanges();
      this.lastError = null;
      this.setStatus(queued ? `Offline (${queued} queued locally)` : 'Offline (saved locally)');
      if (notify) new Notice(queued ? `Semantic Engine: Offline. ${queued} local change(s) queued to sync when back online.` : 'Semantic Engine: Offline. Local notes are safe.');
      return;
    }
    this.busy = true;
    this.syncProgress = null;
    this.setStatus('Syncing (keep Obsidian open)');
    let progressNotice: Notice | null = null;
    let lastNoticeAt = 0;
    try {
      const config = await this.api<{ excluded_prefixes?: string[]; delivery_receipts?: boolean; attachments?: boolean; delta_sync?: boolean; sync_limits?: { max_push_batch?: number; max_push_bytes?: number; max_delta_limit?: number; max_snapshot_limit?: number } }>('/api/config');
      if (!Array.isArray(config.excluded_prefixes)) throw new HttpError(502, 'Unexpected configuration response (check Wi-Fi sign-in). Your notes remain safe on this device.');
      this.excluded = config.excluded_prefixes;
      const result = config.delta_sync
        ? await syncVaultDelta(
            this.local(),
            this.remoteDelta(),
            this.state,
            () => this.checkpoint(),
            this.deviceId(),
            this.excluded,
            {
              maxPushBatch: config.sync_limits?.max_push_batch,
              maxPushBytes: config.sync_limits?.max_push_bytes,
              maxDeltaLimit: config.sync_limits?.max_delta_limit,
              maxSnapshotLimit: config.sync_limits?.max_snapshot_limit,
              forceReconcile: notify,
            }
          )
        : await syncVault(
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
      let attPushed = 0, attPulled = 0, attDeleted = 0;
      let attSkipped: string[] = [];
      if (config.attachments) {
        const attRes = await syncAttachments(this.localBinary(), this.remoteBinary(), this.attachmentState, () => this.checkpointAttachments(), this.excluded);
        attPushed = attRes.pushed; attPulled = attRes.pulled; attDeleted = attRes.deleted; attSkipped = attRes.skipped;
      }
      this.lastSkippedAttachments = attSkipped;
      if (result.pushed || result.deleted || attPushed || attDeleted) await this.api('/api/sync', 'POST', {});
      let receiptPending = false;
      // With delta sync the device cursor (POST /api/sync/cursor) already proves which
      // revisions this device has pulled, so the per-operation receipt sweep is skipped.
      if (config.delivery_receipts && !config.delta_sync) {
        try { receiptPending = (await this.acknowledgeDeliveries()) > 0; } catch { receiptPending = true; }
      }
      this.lastSyncAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const tooLarge = (result as { tooLarge?: string[] }).tooLarge?.length ?? 0;
      const serverBusy = Boolean((result as { serverBusy?: boolean }).serverBusy);
      this.lastError = result.transient.length
        ? serverBusy
          ? `${result.transient.length} note(s) queued: the server is busy or rate-limited and will be retried.`
          : `${result.transient.length} note(s) waiting for stable connection.`
        : null;
      this.setStatus(
        result.conflicts.length
          ? tooLarge === result.conflicts.length
            ? `${tooLarge} note(s) too large to sync (over 256 KB)`
            : `${result.conflicts.length} notes need attention`
          : result.transient.length
            ? serverBusy
              ? 'Server busy, retrying soon (saved locally)'
              : 'Waiting for connection (saved locally)'
            : receiptPending
              ? 'Synced (receipts pending)'
              : 'Synced'
      );
      if (notify || result.conflicts.length || attSkipped.length) {
        const retryNote = result.transient.length ? ` ${result.transient.length} queued for retry.` : '';
        const attNote = attPushed || attPulled || attDeleted ? ` Attachments: ${attPushed} up, ${attPulled} down.` : '';
        const skipNote = attSkipped.length ? ` Skipped ${attSkipped.length} attachment(s) over 10 MB (${attSkipped.slice(0, 3).join(', ')}).` : '';
        new Notice(`Semantic Engine: ${result.pushed} uploaded, ${result.pulled} downloaded, ${result.deleted} deleted.${attNote}${skipNote} ${result.conflicts.length} notes need attention.${retryNote}`);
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

  async retryDeadLetters(): Promise<{ retried: number }> {
    return this.api<{ retried: number }>('/api/index/retry', 'POST', {});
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
      const clearQueued = () => {
        this.state.dirty = (this.state.dirty || []).filter(p => p !== path);
        if (this.state.pendingRenames) delete this.state.pendingRenames[path];
      };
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
            const st = existing.stat ? { mtime: existing.stat.mtime, size: existing.stat.size } : {};
            this.state.files[path] = { sha: saved.sha, hash: await digest(local), ...st };
            this.state.deleted = this.state.deleted.filter(p => p !== path);
            clearQueued();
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
          clearQueued();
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
          const postFile = this.app.vault.getAbstractFileByPath(path);
          const postStat = postFile instanceof TFile && postFile.stat ? { mtime: postFile.stat.mtime, size: postFile.stat.size } : {};
          this.state.files[path] = { sha: remote.sha, hash: await digest(remote.content), ...postStat };
          clearQueued();
        } else {
          // Keep local copy: set baseline to remote SHA and mark dirty so delta sync uploads immediately.
          this.state.files[path] = { sha: remote.sha, hash: await digest(remote.content) };
          if (this.state.pendingRenames) delete this.state.pendingRenames[path];
          this.state.dirty ??= [];
          if (!this.state.dirty.includes(path)) this.state.dirty.push(path);
        }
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
        clearQueued();
        delete this.state.conflicts[path];
        await this.checkpoint();
        await this.api('/api/sync', 'POST', {});
        new Notice('Deleted note from cloud (cloud copy saved in Semantic Engine Conflicts).');
        return true;
      }
      await this.local().replace(path, remote.content, null);
      const restoredFile = this.app.vault.getAbstractFileByPath(path);
      const restoredStat = restoredFile instanceof TFile && restoredFile.stat ? { mtime: restoredFile.stat.mtime, size: restoredFile.stat.size } : {};
      this.state.files[path] = { sha: remote.sha, hash: await digest(remote.content), ...restoredStat };
      this.state.deleted = this.state.deleted.filter(p => p !== path);
      clearQueued();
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
      if (s?.quota_deferred) cloudEl.createEl('p', { text: `Indexing paused by a Cloudflare limit${s.next_retry_at ? ` until ${s.next_retry_at}` : ''}. No notes were marked as failed.`, cls: 'semantic-engine-muted' });
      if (cloud.dead_letter_count) {
        cloudEl.createEl('p', { text: `${cloud.dead_letter_count} note(s) stopped retrying after repeated indexing failures.`, cls: 'semantic-engine-error' });
        const retryBtn = cloudEl.createEl('button', { text: 'Retry failed notes' });
        retryBtn.addEventListener('click', async () => {
          retryBtn.disabled = true;
          try {
            const r = await this.plugin.retryDeadLetters();
            new Notice(`Semantic Engine: ${r.retried} note(s) queued for indexing again.`);
          } catch (e) {
            new Notice(e instanceof Error ? e.message : 'Could not retry failed notes.');
          }
          await this.render();
        });
      }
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
    containerEl.createEl('p', { text: 'Connect each device to the same private vault. Only Markdown notes sync. The configured backend keeps note history. Cloudflare processes embeddings. Connected AI clients receive tool results. No data is sent until you enable sync.' });

    new Setting(containerEl)
      .setName('Server URL')
      .setDesc('Your Cloudflare Worker HTTPS address. Changing to a different server pauses sync.')
      .addText(t => {
        t.setValue(this.plugin.settings.server).setPlaceholder('https://your-engine.workers.dev');
        t.inputEl.addEventListener('blur', () => {
          void this.plugin.setServer(t.getValue()).catch(e => {
            if (t.getValue().trim()) new Notice(e instanceof Error ? e.message : 'Invalid server URL.');
          });
        });
      });

    new Setting(containerEl)
      .setName('Device sync token')
      .setDesc('Stored on this device only. Separate from the owner connection password used for AI clients.')
      .addText(t => { t.inputEl.type = 'password'; t.setValue(this.plugin.token).onChange(v => this.plugin.saveToken(v)); });

    new Setting(containerEl)
      .setName('Test connection')
      .setDesc('Checks server health, device token, backend and cloud index status without modifying notes.')
      .addButton(b => b.setButtonText('Test').onClick(async () => {
        b.setDisabled(true); b.setButtonText('Testing…');
        try { new Notice(await this.plugin.testConnection(), 7000); }
        catch (e) { new Notice(e instanceof Error ? e.message : 'Connection failed.', 7000); }
        finally { b.setDisabled(false); b.setButtonText('Test'); }
      }));

    new Setting(containerEl)
      .setName('Enable sync')
      .setDesc('Uploads local Markdown and downloads remote changes. First-sync differences create conflict copies. Mobile sync runs while Obsidian is open.')
      .addToggle(t => t.setValue(this.plugin.settings.enabled).onChange(async v => {
        this.plugin.settings.enabled = v;
        await this.plugin.saveSettings();
        if (v) void this.plugin.sync(true);
      }));

    new Setting(containerEl)
      .setName('Auto-sync interval (seconds)')
      .setDesc('How often to check for remote changes while Obsidian is open (30 to 600 seconds).')
      .addText(t => {
        t.setValue(String(this.plugin.settings.intervalSeconds || 60)).setPlaceholder('60');
        t.inputEl.type = 'number';
        t.inputEl.addEventListener('blur', () => { void this.plugin.setIntervalSeconds(Number(t.getValue())); });
      });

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
      .setDesc('Verifies SHA-256 checksums, backs up the current version, and rolls back automatically if anything fails.')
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
        .setName('Server wizard, Apple Notes import & Support Mode')
        .setDesc('Open your private server setup page to pair iPhone by QR, import notes, update the server, or manage Support Mode.')
        .addButton(b => b.setButtonText('Open /setup').onClick(() => {
          window.open(`${this.plugin.settings.server}/setup`, '_blank', 'noopener');
        }));
    }

    containerEl.createEl('p', { text: `Device ID: ${this.plugin.deviceId()}`, cls: 'semantic-engine-muted' });
    containerEl.createEl('p', { text: 'Do not run another bidirectional sync service over these notes at the same time. Attachments, Canvas files, hidden folders and Semantic Engine Conflicts are excluded.' });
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
