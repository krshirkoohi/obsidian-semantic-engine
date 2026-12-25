import { attachmentMeta, attachmentPath, digest, digestBytes, HttpError, included, includedAttachment, MAX_ATTACHMENT_BYTES, notePath, validateMarkdown, type RemoteAttachment, type RemoteNote } from '../shared';
import type { Env } from './types';

type Head = { sha: string; size: number; deleted: boolean };
type AttachmentHead = { sha: string; size: number; mime: string; deleted: boolean; at: string };
type Operation = { id: string; path: string; sha: string; commit: string; deleted: boolean; fingerprint: string; at: string };
type Manifest = { commit: string; heads: Record<string, Head>; attachments?: Record<string, AttachmentHead>; operations?: Record<string, Operation> };
export type Delivery = { id: string; path: string; sha: string; deleted: boolean };
export type OperationInput = { id: string; path: string; kind: 'write' | 'append' | 'delete' | 'restore'; expected: string | null; content?: string; revision?: string };
const validId = (id: string) => /^[a-zA-Z0-9_-]{16,100}$/.test(id);
const resultOf = (op: Operation) => ({operation_id:op.id,path:op.path,sha:op.sha,commit:op.commit,deleted:op.deleted,cloud_committed:true,delivery:'pending' as const});
type Revision = { path: string; content: string | null; previous: string | null; at: string };
const MANIFEST = 'vault/manifest.json';
const ARCHIVE_BATCH = 100;
const validSha = (sha: string) => /^[a-f0-9]{64}$/.test(sha);

// Only the manifest publishes a revision. An interrupted or losing write can
// leave an unreachable object, but can never replace a committed note.
export class R2Vault {
  readonly excluded: string[];
  private bucket: R2Bucket;
  private inlineOpLimit: number;
  constructor(env: Env, inlineOpLimit = 1000) {
    if (!env.VAULT_R2) throw new HttpError(503, 'R2 vault is not configured.');
    this.bucket = env.VAULT_R2;
    this.inlineOpLimit = inlineOpLimit;
    this.excluded = (env.EXCLUDED_PREFIXES || '').split('\n').map(s => s.trim()).filter(Boolean);
  }
  allowed(path: string) {
    notePath(path);
    if (!included(path, this.excluded)) throw new HttpError(403, 'This path is excluded from the vault.');
    return path;
  }
  private async snapshot() {
    const object = await this.bucket.get(MANIFEST);
    if (!object) return { manifest: {commit: '0'.repeat(64), heads: {}} as Manifest, etag: null };
    const manifest = await object.json<Manifest>();
    if (!validSha(manifest.commit) || !manifest.heads || typeof manifest.heads !== 'object') throw new HttpError(503, 'Invalid R2 manifest. Restore from backup.');
    return { manifest, etag: object.httpEtag };
  }
  async list(): Promise<{commit: string; notes: RemoteNote[]}> {
    const {manifest} = await this.snapshot();
    return {commit: manifest.commit, notes: Object.entries(manifest.heads).filter(([path, head]) => !head.deleted && included(path, this.excluded)).map(([path, head]) => ({path, sha: head.sha, size: head.size}))};
  }
  private async revision(sha: string): Promise<Revision> {
    if (!validSha(sha)) throw new HttpError(400, 'Invalid revision.');
    const object = await this.bucket.get('vault/revisions/' + sha + '.json');
    if (!object) throw new HttpError(503, 'Missing R2 revision. Restore from backup.');
    const value = await object.json<Revision>();
    if (await digest(JSON.stringify(value)) !== sha) throw new HttpError(503, 'R2 revision failed integrity check.');
    return value;
  }
  async blob(sha: string) {
    const revision = await this.revision(sha);
    this.allowed(revision.path);
    if (revision.content === null) throw new HttpError(404, 'Note was deleted.');
    validateMarkdown(revision.content);
    return revision.content;
  }
  async read(path: string) {
    this.allowed(path);
    const {manifest} = await this.snapshot(), head = manifest.heads[path];
    if (!head || head.deleted) throw new HttpError(404, 'Note not found.');
    return {path, sha: head.sha, content: await this.blob(head.sha), commit: manifest.commit};
  }
  private async findOperation(manifest: Manifest, id: string): Promise<{op: Operation; archived: boolean} | null> {
    const inline = manifest.operations?.[id];
    if (inline) return { op: inline, archived: false };
    const object = await this.bucket.get('vault/operations/' + id + '.json');
    if (!object) return null;
    const op = await object.json<Operation>();
    if (!op || op.id !== id || !validSha(op.sha) || !validSha(op.commit)) throw new HttpError(503, 'Invalid archived operation record.');
    return { op, archived: true };
  }
  private async change(path: string, content: string | null, expected: string | null, tracking?: {id:string; fingerprint:string}) {
    this.allowed(path);
    if (content !== null) validateMarkdown(content);
    if (expected !== null && !validSha(expected)) throw new HttpError(400, 'A valid expected revision is required.');
    const at = new Date().toISOString();
    let writtenSha: string | null = null;
    // Retry manifest CAS collisions caused by concurrent edits to OTHER notes,
    // while strictly rejecting same-note revision mismatches on re-read.
    for (let attempt = 0; attempt < 8; attempt++) {
      const {manifest, etag} = await this.snapshot(), head = manifest.heads[path];
      if (tracking) {
        const found = await this.findOperation(manifest, tracking.id);
        if (found) {
          if (found.op.fingerprint !== tracking.fingerprint) throw new HttpError(409, 'Operation ID was already used for different parameters.');
          return {...resultOf(found.op), replayed:true};
        }
        if (manifest.operations && Object.keys(manifest.operations).length >= this.inlineOpLimit) {
          // Archive oldest superseded operations to immutable objects before committing the new manifest.
          // Because these operations are already committed, an aborted manifest commit leaves them valid.
          const superseded = Object.values(manifest.operations)
            .filter(op => manifest.heads[op.path]?.sha !== op.sha)
            .sort((a, b) => a.at.localeCompare(b.at))
            .slice(0, ARCHIVE_BATCH);
          for (const old of superseded) {
            await this.bucket.put('vault/operations/' + old.id + '.json', JSON.stringify(old), { onlyIf: new Headers({ 'If-None-Match': '*' }) });
            delete manifest.operations[old.id];
          }
          if (Object.keys(manifest.operations).length >= 10000) throw new HttpError(503, 'Operation log is full. Back up and migrate the log before accepting new AI writes.');
        }
      }
      if ((head && !head.deleted ? head.sha : null) !== expected || (content === null && expected === null)) {
        throw new HttpError(409, 'The note changed on another device. Read the latest revision with get_note before editing.');
      }
      if (content !== null && Object.entries(manifest.heads).some(([p,h]) => !h.deleted && p !== path && p.toLowerCase() === path.toLowerCase())) {
        throw new HttpError(409, 'A note with this filename already exists (ignoring case).');
      }
      if (content !== null && (!head || head.deleted) && Object.values(manifest.heads).filter(h=>!h.deleted).length >= 5000) {
        throw new HttpError(413, 'This release supports at most 5,000 active Markdown notes.');
      }
      const revision: Revision = {path, content, previous: head?.sha ?? null, at};
      const encoded = JSON.stringify(revision), sha = await digest(encoded);
      if (writtenSha !== sha) {
        await this.bucket.put('vault/revisions/' + sha + '.json', encoded);
        writtenSha = sha;
      }
      manifest.heads[path] = {sha, size: content === null ? 0 : new TextEncoder().encode(content).length, deleted: content === null};
      manifest.commit = await digest(JSON.stringify(manifest.heads));
      if (tracking) {
        manifest.operations ??= {};
        manifest.operations[tracking.id] = {id:tracking.id,path,sha,commit:manifest.commit,deleted:content===null,fingerprint:tracking.fingerprint,at:revision.at};
      }
      const result = await this.bucket.put(MANIFEST, JSON.stringify(manifest), {onlyIf: new Headers(etag ? {'If-Match': etag} : {'If-None-Match': '*'})});
      if (result) return tracking ? resultOf(manifest.operations![tracking.id]) : {path, sha, commit: manifest.commit};
    }
    throw new HttpError(409, 'Another vault edit was committed concurrently. Refresh and retry.');
  }
  write(path: string, content: string, expectedSha: string | null) { return this.change(path, content, expectedSha); }
  async remove(path: string, expectedSha: string) {
    const {commit} = await this.change(path, null, expectedSha);
    return {path, deleted: true, commit};
  }
  // The cloud revision and delivery record share one conditional manifest publication.
  // A timeout after publication is recoverable using the original operation ID.
  async operate(input: OperationInput) {
    this.allowed(input.path);
    if (!validId(input.id)) throw new HttpError(400,'Use a unique operation ID of 16-100 letters, digits, underscores or hyphens.');
    const fingerprint = await digest(JSON.stringify([input.path,input.kind,input.expected,input.content ?? null,input.revision ?? null]));
    const {manifest} = await this.snapshot();
    const prior = await this.findOperation(manifest, input.id);
    if (prior) {
      if (prior.op.fingerprint !== fingerprint) throw new HttpError(409,'Operation ID was already used for different parameters.');
      return {...resultOf(prior.op),replayed:true};
    }
    let content = input.content ?? '';
    if (input.kind === 'append') {
      const head = manifest.heads[input.path];
      if (!head || head.deleted) throw new HttpError(404,'Note not found.');
      if (head.sha !== input.expected) throw new HttpError(409,'The note changed on another device or in an earlier step. Read the latest revision with get_note before appending with a fresh operation_id.');
      content = (await this.blob(head.sha)) + content;
    }
    if (input.kind === 'restore') {
      // The target must belong to committed history of this exact path.
      let sha: string | null = manifest.heads[input.path]?.sha ?? null;
      let found = false;
      for (let count=0;sha && count<100;count++) {
        const revision = await this.revision(sha);
        if (revision.path !== input.path) throw new HttpError(503,'Invalid history chain.');
        if (sha === input.revision && revision.content !== null) {content=revision.content;found=true;break;}
        sha=revision.previous;
      }
      if (!found) throw new HttpError(404,'Revision is not among the 100 most recent committed, recoverable versions of this note.');
    }
    return this.change(input.path,input.kind==='delete'?null:content,input.expected,{id:input.id,fingerprint});
  }
  async deliveryQueue(offset=0,limit=50,_after?:{seq:number;id:string}): Promise<{deliveries: Delivery[]; next_offset:number|null}> {
    // Legacy manifest backend: OFFSET paging only. Clients detect the missing
    // next_after_seq and fall back to a full sweep.
    const {manifest}=await this.snapshot();
    const current=Object.values(manifest.operations || {}).filter(op=>manifest.heads[op.path]?.sha===op.sha && included(op.path,this.excluded));
    return {deliveries:current.slice(offset,offset+limit).map(({id,path,sha,deleted})=>({id,path,sha,deleted})),next_offset:offset+limit<current.length?offset+limit:null};
  }
  async acknowledge(id:string,device:string,sha:string,status:'applied'|'conflict') {
    if (!validId(id)||!validId(device)||!validSha(sha)) throw new HttpError(400,'Invalid delivery receipt.');
    const {manifest}=await this.snapshot(), found=await this.findOperation(manifest,id);
    if (!found) throw new HttpError(404,'Operation not found.');
    const op=found.op;
    this.allowed(op.path);
    if (op.sha!==sha) throw new HttpError(409,'Receipt revision does not match the operation.');
    // Receipts attest a device observation, not global replication.
    const key='vault/receipts/'+id+'/'+device+'/'+status+'.json';
    await this.bucket.put(key,JSON.stringify({device,sha,status,at:new Date().toISOString()}),{onlyIf:new Headers({'If-None-Match':'*'})});
    return {acknowledged:true};
  }
  async operationStatus(id:string) {
    if (!validId(id)) throw new HttpError(400,'Invalid operation ID.');
    const {manifest}=await this.snapshot(), found=await this.findOperation(manifest,id);
    if (!found) throw new HttpError(404,'Operation not found.');
    const op=found.op;
    this.allowed(op.path);
    const receipts=await this.bucket.list({prefix:'vault/receipts/'+id+'/',limit:100});
    const applied=new Set<string>(),conflicts=new Set<string>();
    for (const object of receipts.objects) {
      const [, , ,device,file]=object.key.split('/');
      if (file==='applied.json') applied.add(device);
      if (file==='conflict.json') conflicts.add(device);
    }
    const current=manifest.heads[op.path]?.sha===op.sha;
    const conflictDevices=[...conflicts].filter(d=>!applied.has(d));
    const {fingerprint:_,...visible}=op;
    return {...visible,cloud_committed:true,current,archived:found.archived,delivery:!current?'superseded':conflictDevices.length?'conflict':applied.size?'acknowledged':'pending',applied_devices:[...applied],conflict_devices:conflictDevices,receipts_truncated:receipts.truncated};
  }
  // Walk only committed history for the requested path. Never expose orphan
  // revisions from a failed concurrent write or an excluded note.
  async history(path: string, limit = 20) {
    this.allowed(path);
    const {manifest} = await this.snapshot();
    let sha: string | null = manifest.heads[path]?.sha ?? null;
    const versions = [];
    while (sha && versions.length < limit) {
      const revision = await this.revision(sha);
      if (revision.path !== path) throw new HttpError(503, 'Invalid history chain.');
      versions.push({sha, at: revision.at, deleted: revision.content === null, content: revision.content});
      sha = revision.previous;
    }
    return {path, versions, truncated: sha !== null};
  }
  async readRevision(path: string, targetSha: string) {
    this.allowed(path);
    if (!validSha(targetSha)) throw new HttpError(400, 'Invalid revision.');
    const {manifest} = await this.snapshot();
    let sha: string | null = manifest.heads[path]?.sha ?? null;
    for (let count = 0; sha && count < 100; count++) {
      const revision = await this.revision(sha);
      if (revision.path !== path) throw new HttpError(503, 'Invalid history chain.');
      if (sha === targetSha) {
        if (revision.content !== null) validateMarkdown(revision.content);
        return {path, sha, at: revision.at, deleted: revision.content === null, content: revision.content};
      }
      sha = revision.previous;
    }
    throw new HttpError(404, 'Revision is not among the 100 most recent committed versions of this note.');
  }

  allowedAttachment(path: string) {
    attachmentPath(path);
    if (!includedAttachment(path, this.excluded)) throw new HttpError(403, 'This attachment path is excluded from the vault.');
    return path;
  }

  async listAttachments(): Promise<{ commit: string; attachments: RemoteAttachment[]; total_bytes: number }> {
    const { manifest } = await this.snapshot();
    const attachments: RemoteAttachment[] = [];
    let total_bytes = 0;
    for (const [path, head] of Object.entries(manifest.attachments || {})) {
      if (head.deleted || !includedAttachment(path, this.excluded)) continue;
      const meta = attachmentMeta(path);
      if (!meta) continue;
      attachments.push({ path, sha: head.sha, size: head.size, type: meta.type, mime: head.mime || meta.mime });
      total_bytes += head.size;
    }
    return { commit: manifest.commit, attachments, total_bytes };
  }

  async readAttachment(path: string): Promise<{ path: string; sha: string; size: number; mime: string; bytes: ArrayBuffer }> {
    this.allowedAttachment(path);
    const { manifest } = await this.snapshot();
    const head = manifest.attachments?.[path];
    if (!head || head.deleted) throw new HttpError(404, 'Attachment not found.');
    const obj = await this.bucket.get('vault/attachments/' + head.sha);
    if (!obj) throw new HttpError(503, 'Missing R2 attachment blob. Restore from backup.');
    const bytes = await obj.arrayBuffer();
    if ((await digestBytes(bytes)) !== head.sha) throw new HttpError(503, 'R2 attachment failed integrity check.');
    return { path, sha: head.sha, size: bytes.byteLength, mime: head.mime, bytes };
  }

  async writeAttachment(path: string, bytes: Uint8Array, mime: string | null, expectedSha: string | null): Promise<RemoteAttachment & { commit: string }> {
    this.allowedAttachment(path);
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new HttpError(413, 'Attachments must be at most 10 MiB. Keep large videos or archives outside the vault.');
    }
    if (expectedSha !== null && !validSha(expectedSha)) throw new HttpError(400, 'A valid expected attachment revision is required.');
    const meta = attachmentMeta(path)!;
    const contentType = mime?.split(';')[0].trim() || meta.mime;
    const sha = await digestBytes(bytes);
    const at = new Date().toISOString();
    let blobPut = false;

    for (let attempt = 0; attempt < 8; attempt++) {
      const { manifest, etag } = await this.snapshot();
      const head = manifest.attachments?.[path];
      if ((head && !head.deleted ? head.sha : null) !== expectedSha) {
        throw new HttpError(409, 'The attachment changed on another device. Refresh before updating.');
      }
      if (Object.entries(manifest.attachments || {}).some(([p, h]) => !h.deleted && p !== path && p.toLowerCase() === path.toLowerCase())) {
        throw new HttpError(409, 'An attachment with this filename already exists (ignoring case).');
      }
      if (!blobPut) {
        await this.bucket.put('vault/attachments/' + sha, bytes, {
          onlyIf: new Headers({ 'If-None-Match': '*' }),
          httpMetadata: { contentType },
        });
        blobPut = true;
      }
      manifest.attachments ??= {};
      manifest.attachments[path] = { sha, size: bytes.byteLength, mime: contentType, deleted: false, at };
      manifest.commit = await digest(JSON.stringify({ heads: manifest.heads, attachments: manifest.attachments }));
      const result = await this.bucket.put(MANIFEST, JSON.stringify(manifest), {
        onlyIf: new Headers(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
      });
      if (result) {
        return { path, sha, size: bytes.byteLength, type: meta.type, mime: contentType, commit: manifest.commit };
      }
    }
    throw new HttpError(409, 'Another vault edit was committed concurrently. Refresh and retry.');
  }

  async removeAttachment(path: string, expectedSha: string): Promise<{ path: string; deleted: true; commit: string }> {
    this.allowedAttachment(path);
    if (!validSha(expectedSha)) throw new HttpError(400, 'A valid expected attachment revision is required.');
    const at = new Date().toISOString();
    for (let attempt = 0; attempt < 8; attempt++) {
      const { manifest, etag } = await this.snapshot();
      const head = manifest.attachments?.[path];
      if (!head || head.deleted || head.sha !== expectedSha) {
        throw new HttpError(409, 'The attachment changed on another device. Refresh before deleting.');
      }
      manifest.attachments![path] = { ...head, deleted: true, at };
      manifest.commit = await digest(JSON.stringify({ heads: manifest.heads, attachments: manifest.attachments }));
      const result = await this.bucket.put(MANIFEST, JSON.stringify(manifest), {
        onlyIf: new Headers(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
      });
      if (result) return { path, deleted: true, commit: manifest.commit };
    }
    throw new HttpError(409, 'Another vault edit was committed concurrently. Refresh and retry.');
  }
}
