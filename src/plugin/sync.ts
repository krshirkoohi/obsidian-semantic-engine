import { CONFLICT_FOLDER, digest, HttpError, included, type BaseNote, type NoteContent, type RemoteNote } from '../shared';
export interface LocalVault {
  paths(): Promise<string[]>;
  read(path: string): Promise<string | null>;
  stat?(path: string): Promise<{ mtime: number; size: number } | null>;
  replace(path: string, content: string, expected: string | null): Promise<void>;
  trash(path: string, expected: string): Promise<void>;
  conflict(path: string, remote: string, sha: string): Promise<void>;
}
export interface RemoteVault {
  list(): Promise<RemoteNote[]>;
  read(path: string): Promise<NoteContent>;
  write(path: string, content: string, sha: string | null): Promise<RemoteNote>;
  remove(path: string, sha: string): Promise<void>;
}
export interface SyncState {
  files: Record<string, BaseNote>;
  deleted: string[];
  conflicts: Record<string,string>;
  cursor?: number;
  dirty?: string[];
  pendingRenames?: Record<string, string>;
  lastFullReconcileAt?: number;
}
export const emptyState = (): SyncState => ({files:{},deleted:[],conflicts:{},dirty:[],pendingRenames:{}});

export function isConflictError(e: unknown): boolean {
  if (e instanceof HttpError) {
    return e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
  }
  const msg = e instanceof Error ? e.message : '';
  return /already exists|256 KiB|not allowed|excluded/i.test(msg);
}

export interface SyncProgress {
  done: number;
  total: number;
  pushed: number;
  pulled: number;
  deleted: number;
  currentPath: string;
}

export async function syncVault(
  local:LocalVault,
  remote:RemoteVault,
  state:SyncState,
  checkpoint:()=>Promise<void>,
  excluded:string[] = [],
  onProgress?: (progress: SyncProgress) => void
) {
  const remoteNotes=(await remote.list()).filter(n=>included(n.path,excluded));
  const remoteMap=new Map(remoteNotes.map(n=>[n.path,n]));
  const paths=new Set([...(await local.paths()).filter(p=>included(p,excluded)),...remoteMap.keys(),...Object.keys(state.files).filter(p=>included(p,excluded))]);
  const sortedPaths=[...paths].sort();
  const total=sortedPaths.length;
  const deletions:{path:string;sha:string}[]=[];
  let pulled=0,pushed=0,deleted=0,done=0,blockDeletes=false;
  const failures:string[]=[], transient:string[]=[];
  const report=(currentPath:string)=>onProgress?.({done,total,pushed,pulled,deleted,currentPath});
  for (const path of sortedPaths) {
    done++;
    try {
      const text=await local.read(path), r=remoteMap.get(path), base=state.files[path];
      const hash=text===null?null:await digest(text);
      if(text!==null) state.deleted=state.deleted.filter(p=>p!==path);
      if(text===null&&!r) {delete state.files[path];delete state.conflicts[path];state.deleted=state.deleted.filter(p=>p!==path);await checkpoint();continue;}
      if(text===null&&r) {
        if(base&&state.deleted.includes(path)) {
          if(r.sha!==base.sha) {
            const fresh=await remote.read(path);
            await local.conflict(path,fresh.content,fresh.sha);
            state.conflicts[path]='Deleted here, edited in the cloud. Cloud copy saved in Semantic Engine Conflicts; restore or resolve before deleting.';
            failures.push(path);await checkpoint();continue;
          }
          deletions.push({path,sha:base.sha});continue;
        }
        const fresh=await remote.read(path);
        await local.replace(path,fresh.content,null);
        state.files[path]={sha:fresh.sha,hash:await digest(fresh.content)};delete state.conflicts[path];pulled++;await checkpoint();report(path);continue;
      }
      if(text!==null&&!r) {
        if(base) {
          if(hash===base.hash) {await local.trash(path,text);delete state.files[path];delete state.conflicts[path];deleted++;await checkpoint();continue;}
          state.conflicts[path]='Edited here, deleted in the cloud. Choose which version to keep.';failures.push(path);await checkpoint();continue;
        }
        // Handle case-only rename on case-insensitive filesystems (macOS/iOS APFS):
        // remove the unchanged case-variant source first so the server does not reject with 409.
        const caseSource=state.deleted.find(old=>old!==path&&old.toLowerCase()===path.toLowerCase());
        if(caseSource) {
          const oldBase=state.files[caseSource], oldRemote=remoteMap.get(caseSource);
          if(oldBase&&oldRemote&&oldRemote.sha===oldBase.sha&&await local.read(caseSource)===null) {
            await remote.remove(caseSource,oldBase.sha);
            remoteMap.delete(caseSource);
            const queued=deletions.findIndex(d=>d.path===caseSource);
            if(queued!==-1) deletions.splice(queued,1);
            delete state.files[caseSource];delete state.conflicts[caseSource];
            state.deleted=state.deleted.filter(p=>p!==caseSource);
            deleted++;await checkpoint();
          }
        }
        const written=await remote.write(path,text,null);
        state.files[path]={sha:written.sha,hash:hash!};delete state.conflicts[path];pushed++;await checkpoint();report(path);continue;
      }
      if(text!==null&&r) {
        if(base&&r.sha===base.sha) {
          if(hash!==base.hash) {const written=await remote.write(path,text,base.sha);state.files[path]={sha:written.sha,hash:hash!};pushed++;report(path);}
          delete state.conflicts[path];await checkpoint();continue;
        }
        const fresh=await remote.read(path), remoteHash=await digest(fresh.content);
        if(hash===remoteHash) {state.files[path]={sha:fresh.sha,hash:remoteHash};delete state.conflicts[path];await checkpoint();continue;}
        if(base&&hash===base.hash) {
          await local.replace(path,fresh.content,text);state.files[path]={sha:fresh.sha,hash:remoteHash};delete state.conflicts[path];pulled++;await checkpoint();report(path);continue;
        }
        await local.conflict(path,fresh.content,fresh.sha);
        state.conflicts[path]='Both copies differ. Your note is unchanged; the cloud copy is in Semantic Engine Conflicts.';failures.push(path);await checkpoint();
      }
    } catch(e) {
      blockDeletes=true;
      if (isConflictError(e)) {
        failures.push(path);
        state.conflicts[path]=e instanceof Error?e.message:'Sync conflict; changes kept locally.';
        await checkpoint();
      } else {
        transient.push(path);
      }
    }
  }
  // Finish uploads before deletions: a failed rename upload must not delete the source.
  if(!blockDeletes) for(const item of deletions) {
    try {
      if(await local.read(item.path)!==null) continue;
      await remote.remove(item.path,item.sha);delete state.files[item.path];delete state.conflicts[item.path];state.deleted=state.deleted.filter(p=>p!==item.path);deleted++;await checkpoint();
    } catch(e) {
      if (isConflictError(e)) {
        failures.push(item.path);
        state.conflicts[item.path]=e instanceof Error?e.message:'Delete conflict.';
        await checkpoint();
      } else {
        transient.push(item.path);
      }
    }
  }
  return {pulled,pushed,deleted,conflicts:[...new Set(failures)],transient:[...new Set(transient)]};
}

// A receipt must describe a verified local copy, not simply a successful HTTP read.
// Superseded revisions need not be applied; the next sync always reads the live head.
export type Delivery = {id:string;path:string;sha:string;deleted:boolean};
export async function deliveryReceipt(local:LocalVault,state:SyncState,item:Delivery):Promise<'applied'|'conflict'|null> {
  if (state.conflicts[item.path]) return 'conflict';
  const text=await local.read(item.path),base=state.files[item.path];
  if (item.deleted) return text===null&&!base?'applied':null;
  return text!==null&&base?.sha===item.sha&&base.hash===await digest(text)?'applied':null;
}

export function conflictSourcePath(path: string): string | null {
  const prefix = CONFLICT_FOLDER + '/';
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  const match = rest.match(/^(.*)\.remote-[a-f0-9]{12}\.md$/i);
  return match ? match[1] + '.md' : null;
}

export interface DeltaEvent {
  seq: number;
  op_id: string;
  kind: string;
  path: string;
  old_path: string | null;
  sha: string;
  prev_sha: string | null;
  size: number;
  mime: string | null;
  deleted: boolean;
  at: string;
}

export interface DeltaPushOp {
  op_id: string;
  kind: 'write' | 'append' | 'delete' | 'restore' | 'rename';
  path: string;
  old_path?: string;
  expected_sha: string | null;
  content?: string;
}

export interface DeltaPushResult {
  op_id: string;
  ok: boolean;
  status: number;
  seq?: number;
  path?: string;
  old_path?: string | null;
  sha?: string;
  deleted?: boolean;
  error?: string;
}

export interface DeltaRemoteVault {
  delta(cursor: number, limit: number): Promise<
    | { expired: false; events: DeltaEvent[]; next_cursor: number; has_more: boolean; head_seq: number }
    | { expired: true; code: 'cursor_expired'; min_cursor: number; head_seq: number }
  >;
  snapshot(afterPath: string, limit: number, snapshotSeq?: number): Promise<{
    snapshot_seq: number;
    notes: RemoteNote[];
    next_after: string | null;
    has_more: boolean;
  }>;
  push(operations: DeltaPushOp[]): Promise<{ head_seq: number; results: DeltaPushResult[] }>;
  read(path: string): Promise<NoteContent>;
  setCursor(deviceId: string, ackSeq: number): Promise<void>;
}

const FULL_RECONCILE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Bounded, cursor-based delta sync for large vaults (respects Cloudflare Free Tier batch limits).
 * Routine cycles only touch remote journal events since `state.cursor` and locally dirty/deleted paths.
 * Falls back automatically to consistent snapshot recovery on initial sync or `410 cursor_expired`.
 */
export async function syncVaultDelta(
  local: LocalVault,
  remote: DeltaRemoteVault,
  state: SyncState,
  checkpoint: () => Promise<void>,
  deviceId: string,
  excluded: string[] = [],
  opts: { maxPushBatch?: number; maxDeltaLimit?: number; maxSnapshotLimit?: number; forceReconcile?: boolean } = {}
) {
  const maxPushBatch = Math.max(1, Math.min(20, opts.maxPushBatch ?? 20));
  const maxDeltaLimit = Math.max(1, Math.min(250, opts.maxDeltaLimit ?? 100));
  const maxSnapshotLimit = Math.max(1, Math.min(500, opts.maxSnapshotLimit ?? 200));

  state.dirty ??= [];
  state.pendingRenames ??= {};

  let pulled = 0, pushed = 0, deleted = 0;
  const failures: string[] = [], transient: string[] = [];

  const applyRemotePresent = async (path: string, remoteSha: string) => {
    if (!included(path, excluded)) return;
    const base = state.files[path];
    if (base && base.sha === remoteSha) return;
    const text = await local.read(path);
    const localHash = text === null ? null : await digest(text);
    if (text === null) {
      if (base && state.deleted.includes(path)) {
        const fresh = await remote.read(path);
        await local.conflict(path, fresh.content, fresh.sha);
        state.conflicts[path] = 'Deleted here, edited in the cloud. Cloud copy saved in Semantic Engine Conflicts.';
        failures.push(path);
        return;
      }
      const fresh = await remote.read(path);
      await local.replace(path, fresh.content, null);
      const st = local.stat ? await local.stat(path) : null;
      state.files[path] = { sha: fresh.sha, hash: await digest(fresh.content), ...(st ? { mtime: st.mtime, size: st.size } : {}) };
      delete state.conflicts[path];
      pulled++;
      return;
    }
    const fresh = await remote.read(path);
    const remoteHash = await digest(fresh.content);
    if (localHash === remoteHash) {
      const st = local.stat ? await local.stat(path) : null;
      state.files[path] = { sha: fresh.sha, hash: remoteHash, ...(st ? { mtime: st.mtime, size: st.size } : {}) };
      delete state.conflicts[path];
      return;
    }
    if (base && localHash === base.hash) {
      await local.replace(path, fresh.content, text);
      const st = local.stat ? await local.stat(path) : null;
      state.files[path] = { sha: fresh.sha, hash: remoteHash, ...(st ? { mtime: st.mtime, size: st.size } : {}) };
      delete state.conflicts[path];
      pulled++;
      return;
    }
    await local.conflict(path, fresh.content, fresh.sha);
    state.conflicts[path] = 'Both copies differ. Your note is unchanged; the cloud copy is in Semantic Engine Conflicts.';
    failures.push(path);
  };

  const applyRemoteDeleted = async (path: string) => {
    if (!included(path, excluded)) return;
    const text = await local.read(path);
    const base = state.files[path];
    if (text === null) {
      delete state.files[path];
      delete state.conflicts[path];
      state.deleted = state.deleted.filter(p => p !== path);
      return;
    }
    const localHash = await digest(text);
    if (base && localHash === base.hash) {
      await local.trash(path, text);
      delete state.files[path];
      delete state.conflicts[path];
      deleted++;
      return;
    }
    state.conflicts[path] = 'Edited here, deleted in the cloud. Choose which version to keep.';
    failures.push(path);
  };

  const runSnapshotRecovery = async () => {
    let afterPath = '';
    let snapshotSeq: number | undefined;
    const seenRemote = new Set<string>();
    while (true) {
      const page = await remote.snapshot(afterPath, maxSnapshotLimit, snapshotSeq);
      if (snapshotSeq === undefined) snapshotSeq = page.snapshot_seq;
      for (const note of page.notes) {
        if (!included(note.path, excluded)) continue;
        seenRemote.add(note.path);
        try {
          await applyRemotePresent(note.path, note.sha);
        } catch (e) {
          if (isConflictError(e)) { failures.push(note.path); state.conflicts[note.path] = e instanceof Error ? e.message : 'Sync conflict.'; }
          else transient.push(note.path);
        }
      }
      await checkpoint();
      if (!page.has_more || !page.next_after) break;
      afterPath = page.next_after;
    }
    // Any previously tracked file absent from the snapshot was deleted remotely.
    for (const tracked of Object.keys(state.files)) {
      if (!seenRemote.has(tracked) && included(tracked, excluded)) {
        try { await applyRemoteDeleted(tracked); }
        catch { transient.push(tracked); }
      }
    }
    state.cursor = snapshotSeq ?? 0;
    await checkpoint();
  };

  // Step 1: Pull remote changes (initial snapshot or cursor delta; auto-recover on 410 cursor_expired).
  if (state.cursor === undefined) {
    await runSnapshotRecovery();
  }
  while (true) {
    const page = await remote.delta(state.cursor ?? 0, maxDeltaLimit);
    if (page.expired) {
      await runSnapshotRecovery();
      continue;
    }
    for (const ev of page.events) {
      if (ev.kind === 'attachment_put' || ev.kind === 'attachment_delete') continue;
      try {
        if (ev.kind === 'rename' && ev.old_path) {
          await applyRemoteDeleted(ev.old_path);
        }
        if (ev.deleted) {
          await applyRemoteDeleted(ev.path);
        } else {
          await applyRemotePresent(ev.path, ev.sha);
        }
      } catch (e) {
        if (isConflictError(e)) { failures.push(ev.path); state.conflicts[ev.path] = e instanceof Error ? e.message : 'Sync conflict.'; }
        else transient.push(ev.path);
      }
    }
    state.cursor = page.next_cursor;
    await checkpoint();
    if (!page.has_more) break;
  }

  // Step 2: Periodic safety scan for local edits made while Obsidian was closed.
  // Uses in-memory mtime/size stat fast-path when available to avoid full-vault disk hashing.
  const now = Date.now();
  const needFullScan = opts.forceReconcile || !state.lastFullReconcileAt || now - state.lastFullReconcileAt > FULL_RECONCILE_INTERVAL_MS;
  if (needFullScan) {
    const localPaths = (await local.paths()).filter(p => included(p, excluded));
    const localSet = new Set(localPaths);
    for (const p of localPaths) {
      const base = state.files[p];
      if (!base) {
        if (!state.dirty.includes(p)) state.dirty.push(p);
      } else {
        if (local.stat && base.mtime !== undefined && base.size !== undefined) {
          const st = await local.stat(p);
          if (st && st.mtime === base.mtime && st.size === base.size) continue;
        }
        const text = await local.read(p);
        if (text !== null && (await digest(text)) !== base.hash && !state.dirty.includes(p)) {
          state.dirty.push(p);
        }
      }
    }
    for (const tracked of Object.keys(state.files)) {
      if (!localSet.has(tracked) && included(tracked, excluded) && !state.deleted.includes(tracked)) {
        state.deleted.push(tracked);
      }
    }
    state.lastFullReconcileAt = now;
    await checkpoint();
  }

  // Step 3: Push local dirty/rename/delete queue in Free-Tier batches (<= 20 ops per request).
  const pendingOps: { op: DeltaPushOp; hash?: string }[] = [];
  const handledPaths = new Set<string>();

  for (const [newPath, oldPath] of Object.entries(state.pendingRenames)) {
    if (!included(newPath, excluded) || !included(oldPath, excluded)) {
      delete state.pendingRenames[newPath];
      continue;
    }
    const text = await local.read(newPath);
    const oldBase = state.files[oldPath];
    if (text !== null && oldBase && (await local.read(oldPath)) === null) {
      const hash = await digest(text);
      const opId = `ren-${(await digest(`${deviceId}:${oldPath}:${newPath}:${oldBase.sha}:${hash}`)).slice(0, 32)}`;
      pendingOps.push({
        op: { op_id: opId, kind: 'rename', old_path: oldPath, path: newPath, expected_sha: oldBase.sha, content: text },
        hash,
      });
      handledPaths.add(newPath);
      handledPaths.add(oldPath);
    } else {
      delete state.pendingRenames[newPath];
    }
  }

  for (const path of [...new Set(state.dirty)]) {
    if (handledPaths.has(path) || !included(path, excluded)) continue;
    const text = await local.read(path);
    if (text === null) {
      state.dirty = state.dirty.filter(p => p !== path);
      continue;
    }
    const hash = await digest(text);
    const base = state.files[path];
    if (base && base.hash === hash) {
      state.dirty = state.dirty.filter(p => p !== path);
      continue;
    }
    const expected = base ? base.sha : null;
    const opId = `put-${(await digest(`${deviceId}:${path}:${expected || 'new'}:${hash}`)).slice(0, 32)}`;
    pendingOps.push({
      op: { op_id: opId, kind: 'write', path, expected_sha: expected, content: text },
      hash,
    });
    handledPaths.add(path);
  }

  for (const path of [...new Set(state.deleted)]) {
    if (handledPaths.has(path) || !included(path, excluded)) continue;
    if ((await local.read(path)) !== null) {
      state.deleted = state.deleted.filter(p => p !== path);
      continue;
    }
    const base = state.files[path];
    if (!base) {
      state.deleted = state.deleted.filter(p => p !== path);
      continue;
    }
    const opId = `del-${(await digest(`${deviceId}:${path}:${base.sha}`)).slice(0, 32)}`;
    pendingOps.push({
      op: { op_id: opId, kind: 'delete', path, expected_sha: base.sha },
    });
  }

  for (let i = 0; i < pendingOps.length; i += maxPushBatch) {
    const slice = pendingOps.slice(i, i + maxPushBatch);
    let res: { head_seq: number; results: DeltaPushResult[] };
    try {
      res = await remote.push(slice.map(s => s.op));
    } catch {
      // Back off immediately on transient/429 network errors instead of hammering Cloudflare.
      for (const rem of pendingOps.slice(i)) transient.push(rem.op.path);
      await checkpoint();
      break;
    }
    let hitRateLimit = false;
    for (let j = 0; j < slice.length; j++) {
      const { op, hash } = slice[j];
      const item = res.results[j];
      if (!item) continue;
      if (item.ok && item.sha) {
        const st = op.kind !== 'delete' && local.stat ? await local.stat(op.path) : null;
        if (op.kind === 'rename' && op.old_path) {
          delete state.files[op.old_path];
          delete state.conflicts[op.old_path];
          delete state.pendingRenames[op.path];
          state.deleted = state.deleted.filter(p => p !== op.old_path);
          state.dirty = state.dirty.filter(p => p !== op.path);
          state.files[op.path] = { sha: item.sha, hash: hash!, ...(st ? { mtime: st.mtime, size: st.size } : {}) };
          pushed++;
        } else if (op.kind === 'delete') {
          delete state.files[op.path];
          delete state.conflicts[op.path];
          state.deleted = state.deleted.filter(p => p !== op.path);
          deleted++;
        } else {
          state.files[op.path] = { sha: item.sha, hash: hash!, ...(st ? { mtime: st.mtime, size: st.size } : {}) };
          delete state.conflicts[op.path];
          state.dirty = state.dirty.filter(p => p !== op.path);
          pushed++;
        }
        if (item.seq && item.seq > (state.cursor ?? 0)) state.cursor = item.seq;
      } else if (item.status >= 400 && item.status < 500 && item.status !== 408 && item.status !== 429) {
        failures.push(op.path);
        state.conflicts[op.path] = item.error || 'Sync conflict; local changes kept safely.';
      } else {
        transient.push(op.path);
        if (item.status === 429 || item.status >= 500) hitRateLimit = true;
      }
    }
    await checkpoint();
    if (hitRateLimit) {
      for (const rem of pendingOps.slice(i + maxPushBatch)) transient.push(rem.op.path);
      break;
    }
  }

  if (state.cursor !== undefined) {
    try { await remote.setCursor(deviceId, state.cursor); } catch {}
  }

  return { pulled, pushed, deleted, conflicts: [...new Set(failures)], transient: [...new Set(transient)], cursor: state.cursor ?? 0 };
}
