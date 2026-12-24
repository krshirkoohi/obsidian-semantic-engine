import { attachmentMeta, CONFLICT_FOLDER, digestBytes, includedAttachment, MAX_ATTACHMENT_BYTES, type RemoteAttachment } from '../shared';
import { isConflictError } from './sync';

export interface LocalBinaryVault {
  paths(): Promise<string[]>;
  readBinary(path: string): Promise<ArrayBuffer | null>;
  writeBinary(path: string, data: ArrayBuffer, expectedSha?: string | null): Promise<void>;
  trash(path: string, expectedSha?: string): Promise<void>;
  conflictBinary(path: string, data: ArrayBuffer, sha: string): Promise<void>;
}

export interface RemoteBinaryVault {
  list(): Promise<RemoteAttachment[]>;
  read(path: string): Promise<{ sha: string; data: ArrayBuffer }>;
  write(path: string, data: ArrayBuffer, mime: string, expectedSha: string | null): Promise<RemoteAttachment>;
  remove(path: string, expectedSha: string): Promise<void>;
}

export interface AttachmentSyncState {
  files: Record<string, { sha: string; size: number }>;
  deleted: string[];
  conflicts?: Record<string, string>;
}

export const emptyAttachmentState = (): AttachmentSyncState => ({ files: {}, deleted: [], conflicts: {} });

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
  state.conflicts ??= {};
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
      const bytes = await local.readBinary(path);
      const r = remoteMap.get(path);
      const base = state.files[path];
      if (bytes !== null) state.deleted = state.deleted.filter(p => p !== path);

      if (bytes !== null && bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        skipped.push(path);
        continue;
      }
      const sha = bytes === null ? null : await digestBytes(bytes);

      if (bytes === null && !r) {
        delete state.files[path];
        delete state.conflicts[path];
        state.deleted = state.deleted.filter(p => p !== path);
        await checkpoint();
        continue;
      }

      if (bytes === null && r) {
        if (base && state.deleted.includes(path)) {
          if (r.sha !== base.sha) {
            const fresh = await remote.read(path);
            await local.conflictBinary(path, fresh.data, fresh.sha);
            state.conflicts[path] = 'Deleted on this device, updated in your cloud vault. A copy was saved in Semantic Engine Conflicts.';
            conflicts.push(path);
            await checkpoint();
            continue;
          }
          deletions.push({ path, sha: base.sha });
          continue;
        }
        const fresh = await remote.read(path);
        await local.writeBinary(path, fresh.data, null);
        state.files[path] = { sha: fresh.sha, size: fresh.data.byteLength };
        delete state.conflicts[path];
        pulled++;
        await checkpoint();
        continue;
      }

      if (bytes !== null && !r) {
        if (base) {
          if (sha === base.sha) {
            await local.trash(path, base.sha);
            delete state.files[path];
            delete state.conflicts[path];
            deleted++;
            await checkpoint();
            continue;
          }
          state.conflicts[path] = 'Updated on this device, removed in your cloud vault. Your local file was kept safe.';
          conflicts.push(path);
          await checkpoint();
          continue;
        }
        const meta = attachmentMeta(path)!;
        const written = await remote.write(path, bytes, meta.mime, null);
        state.files[path] = { sha: written.sha, size: written.size };
        delete state.conflicts[path];
        pushed++;
        await checkpoint();
        continue;
      }

      if (bytes !== null && r) {
        if (sha === r.sha) {
          state.files[path] = { sha: r.sha, size: bytes.byteLength };
          delete state.conflicts[path];
          await checkpoint();
          continue;
        }
        if (base && r.sha === base.sha) {
          const meta = attachmentMeta(path)!;
          const written = await remote.write(path, bytes, meta.mime, base.sha);
          state.files[path] = { sha: written.sha, size: written.size };
          delete state.conflicts[path];
          pushed++;
          await checkpoint();
          continue;
        }
        if (base && sha === base.sha) {
          const fresh = await remote.read(path);
          await local.writeBinary(path, fresh.data, base.sha);
          state.files[path] = { sha: fresh.sha, size: fresh.data.byteLength };
          delete state.conflicts[path];
          pulled++;
          await checkpoint();
          continue;
        }
        const fresh = await remote.read(path);
        await local.conflictBinary(path, fresh.data, fresh.sha);
        state.conflicts[path] = 'Both copies differ. Your local image/file is unchanged; the cloud copy is in Semantic Engine Conflicts.';
        conflicts.push(path);
        await checkpoint();
      }
    } catch (e) {
      blockDeletes = true;
      if (isConflictError(e)) {
        conflicts.push(path);
        state.conflicts[path] = e instanceof Error ? e.message : 'File sync conflict; your local copy was kept safe.';
        await checkpoint();
      } else {
        transient.push(path);
      }
    }
  }

  if (!blockDeletes) {
    for (const item of deletions) {
      try {
        if ((await local.readBinary(item.path)) !== null) continue;
        await remote.remove(item.path, item.sha);
        delete state.files[item.path];
        delete state.conflicts[item.path];
        state.deleted = state.deleted.filter(p => p !== item.path);
        deleted++;
        await checkpoint();
      } catch (e) {
        if (isConflictError(e)) {
          conflicts.push(item.path);
          state.conflicts[item.path] = e instanceof Error ? e.message : 'Could not remove file from cloud.';
          await checkpoint();
        } else {
          transient.push(item.path);
        }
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
