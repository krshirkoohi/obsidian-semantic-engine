import { attachmentMeta, CONFLICT_FOLDER, digestBytes, includedAttachment, MAX_ATTACHMENT_BYTES, type RemoteAttachment } from '../shared';
import { isConflictError } from './sync';

export interface LocalBinaryVault {
  paths(): Promise<string[]>;
  readBinary(path: string): Promise<ArrayBuffer | null>;
  stat?(path: string): Promise<{ mtime: number; size: number } | null>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  trash(path: string): Promise<void>;
  conflictBinary(path: string, data: ArrayBuffer, sha: string): Promise<void>;
}

export interface RemoteBinaryVault {
  list(): Promise<RemoteAttachment[]>;
  read(path: string): Promise<{ sha: string; data: ArrayBuffer }>;
  write(path: string, data: ArrayBuffer, mime: string, expectedSha: string | null): Promise<RemoteAttachment>;
  remove(path: string, expectedSha: string): Promise<void>;
}

export interface AttachmentSyncState {
  files: Record<string, { sha: string; size: number; mtime?: number }>;
  deleted: string[];
}

export const emptyAttachmentState = (): AttachmentSyncState => ({ files: {}, deleted: [] });

export function attachmentConflictPath(path: string, sha: string): string {
  const dot = path.lastIndexOf('.');
  if (dot > path.lastIndexOf('/')) {
    return `${CONFLICT_FOLDER}/${path.slice(0, dot)}.remote-${sha.slice(0, 12)}${path.slice(dot)}`;
  }
  return `${CONFLICT_FOLDER}/${path}.remote-${sha.slice(0, 12)}`;
}

export async function syncAttachments(
  local: LocalBinaryVault,
  remote: RemoteBinaryVault,
  state: AttachmentSyncState,
  checkpoint: () => Promise<void>,
  excluded: string[] = []
) {
  const remoteList = (await remote.list()).filter(a => includedAttachment(a.path, excluded));
  const remoteMap = new Map(remoteList.map(a => [a.path, a]));
  const localPaths = (await local.paths()).filter(p => includedAttachment(p, excluded));
  const paths = new Set([
    ...localPaths,
    ...remoteMap.keys(),
    ...Object.keys(state.files).filter(p => includedAttachment(p, excluded)),
  ]);

  const deletions: { path: string; sha: string }[] = [];
  let pulled = 0, pushed = 0, deleted = 0, blockDeletes = false;
  const conflicts: string[] = [], transient: string[] = [], skipped: string[] = [];

  for (const path of [...paths].sort()) {
    try {
      const r = remoteMap.get(path);
      const base = state.files[path];
      const st = local.stat ? await local.stat(path) : null;
      if (st) {
        if (st.size > MAX_ATTACHMENT_BYTES) {
          skipped.push(path);
          continue;
        }
        // Fast-path: if remote SHA, local mtime and local size are unchanged, skip binary disk read and SHA-256 hashing.
        if (r && base && base.sha === r.sha && base.mtime !== undefined && base.mtime === st.mtime && base.size === st.size) {
          state.deleted = state.deleted.filter(p => p !== path);
          continue;
        }
      }
      const bytes = await local.readBinary(path);
      if (bytes !== null) state.deleted = state.deleted.filter(p => p !== path);

      if (bytes !== null && bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        skipped.push(path);
        continue;
      }
      const sha = bytes === null ? null : await digestBytes(bytes);

      if (bytes === null && !r) {
        delete state.files[path];
        state.deleted = state.deleted.filter(p => p !== path);
        await checkpoint();
        continue;
      }

      if (bytes === null && r) {
        if (base && state.deleted.includes(path)) {
          if (r.sha !== base.sha) {
            const fresh = await remote.read(path);
            await local.conflictBinary(path, fresh.data, fresh.sha);
            conflicts.push(path);
            await checkpoint();
            continue;
          }
          deletions.push({ path, sha: base.sha });
          continue;
        }
        const fresh = await remote.read(path);
        await local.writeBinary(path, fresh.data);
        const postSt = local.stat ? await local.stat(path) : null;
        state.files[path] = { sha: fresh.sha, size: fresh.data.byteLength, ...(postSt ? { mtime: postSt.mtime } : {}) };
        pulled++;
        await checkpoint();
        continue;
      }

      if (bytes !== null && !r) {
        if (base) {
          if (sha === base.sha) {
            await local.trash(path);
            delete state.files[path];
            deleted++;
            await checkpoint();
            continue;
          }
          conflicts.push(path);
          await checkpoint();
          continue;
        }
        const meta = attachmentMeta(path)!;
        const written = await remote.write(path, bytes, meta.mime, null);
        state.files[path] = { sha: written.sha, size: written.size, ...(st ? { mtime: st.mtime } : {}) };
        pushed++;
        await checkpoint();
        continue;
      }

      if (bytes !== null && r) {
        if (sha === r.sha) {
          state.files[path] = { sha: r.sha, size: bytes.byteLength, ...(st ? { mtime: st.mtime } : {}) };
          await checkpoint();
          continue;
        }
        if (base && r.sha === base.sha) {
          const meta = attachmentMeta(path)!;
          const written = await remote.write(path, bytes, meta.mime, base.sha);
          state.files[path] = { sha: written.sha, size: written.size, ...(st ? { mtime: st.mtime } : {}) };
          pushed++;
          await checkpoint();
          continue;
        }
        if (base && sha === base.sha) {
          const fresh = await remote.read(path);
          await local.writeBinary(path, fresh.data);
          const postSt = local.stat ? await local.stat(path) : null;
          state.files[path] = { sha: fresh.sha, size: fresh.data.byteLength, ...(postSt ? { mtime: postSt.mtime } : {}) };
          pulled++;
          await checkpoint();
          continue;
        }
        const fresh = await remote.read(path);
        await local.conflictBinary(path, fresh.data, fresh.sha);
        conflicts.push(path);
        await checkpoint();
      }
    } catch (e) {
      blockDeletes = true;
      if (isConflictError(e)) conflicts.push(path);
      else transient.push(path);
    }
  }

  if (!blockDeletes) {
    for (const item of deletions) {
      try {
        if ((await local.readBinary(item.path)) !== null) continue;
        await remote.remove(item.path, item.sha);
        delete state.files[item.path];
        state.deleted = state.deleted.filter(p => p !== item.path);
        deleted++;
        await checkpoint();
      } catch (e) {
        if (isConflictError(e)) conflicts.push(item.path);
        else transient.push(item.path);
      }
    }
  }

  return {
    pulled,
    pushed,
    deleted,
    conflicts: [...new Set(conflicts)],
    transient: [...new Set(transient)],
    skipped: [...new Set(skipped)],
  };
}
