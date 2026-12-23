import { HttpError, included, notePath, validateMarkdown, digest, type RemoteNote } from '../shared';
import type { Env } from './types';

import { MANIFEST, revisionKey, validSha, parseManifest, parseRevision, checkHead, type Manifest, type Revision } from './r2-integrity';

// Only the manifest publishes a revision. An interrupted or losing write can
// leave an unreachable object, but can never replace a committed note.
export class R2Vault {
  readonly excluded: string[];
  private bucket: R2Bucket;
  constructor(env: Env) {
    if (!env.VAULT_R2) throw new HttpError(503, 'R2 vault is not configured.');
    this.bucket = env.VAULT_R2;
    this.excluded = (env.EXCLUDED_PREFIXES || '').split('\n').map(s => s.trim()).filter(Boolean);
  }
  allowed(path: string) {
    notePath(path);
    if (!included(path, this.excluded)) throw new HttpError(403, 'This path is excluded from the vault.');
    return path;
  }
  private async snapshot() {
    let object = await this.bucket.get(MANIFEST);
    if (!object) {
      // A missing manifest in a previously populated bucket is not an empty vault.
      const revisions=await this.bucket.list({prefix:'vault/revisions/',limit:1});
      if(revisions.objects.length){
        object=await this.bucket.get(MANIFEST); // concurrent first initialization
        if(!object)throw new HttpError(503,'R2 manifest is missing but revisions exist. Restore from backup.');
      }else return { manifest: {commit: '0'.repeat(64), heads: {}} as Manifest, etag: null };
    }
    const manifest = await parseManifest(await object.text());
    return { manifest, etag: object.httpEtag };
  }
  async list(): Promise<{commit: string; notes: RemoteNote[]}> {
    const {manifest} = await this.snapshot();
    return {commit: manifest.commit, notes: Object.entries(manifest.heads).filter(([path, head]) => !head.deleted && included(path, this.excluded)).map(([path, head]) => ({path, sha: head.sha, size: head.size}))};
  }
  private async revision(sha: string): Promise<Revision> {
    if (!validSha(sha)) throw new HttpError(400, 'Invalid revision.');
    const object = await this.bucket.get(revisionKey(sha));
    if (!object) throw new HttpError(503, 'Missing R2 revision. Restore from backup.');
    return parseRevision(await object.text(),sha);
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
    const revision=await this.revision(head.sha);checkHead(path,head,revision);
    return {path, sha: head.sha, content: revision.content!, commit: manifest.commit};
  }
  private async change(path: string, content: string | null, expected: string | null) {
    this.allowed(path);
    if (content !== null) validateMarkdown(content);
    if (expected !== null && !validSha(expected)) throw new HttpError(400, 'A valid expected revision is required.');
    let {manifest, etag} = await this.snapshot();
    if(etag===null){
      // Initialize before putting a revision, so interrupted first writes cannot
      // leave a previously populated-looking bucket without a manifest.
      const initial={heads:{},commit:await digest('{}')};
      await this.bucket.put(MANIFEST,JSON.stringify(initial),{onlyIf:new Headers({'If-None-Match':'*'})});
      ({manifest,etag}=await this.snapshot());
      if(etag===null)throw new HttpError(503,'Could not initialize vault.');
    }
    const head=manifest.heads[path];
    if ((head && !head.deleted ? head.sha : null) !== expected || (content === null && expected === null)) throw new HttpError(409, 'The note changed on another device. Refresh before editing.');
    if (content !== null && Object.entries(manifest.heads).some(([p,h]) => !h.deleted && p !== path && p.toLowerCase() === path.toLowerCase())) throw new HttpError(409, 'A note with this filename already exists (ignoring case).');
    if (content !== null && (!head || head.deleted) && Object.values(manifest.heads).filter(h=>!h.deleted).length >= 5000) throw new HttpError(413, 'This release supports at most 5,000 active Markdown notes.');
    if(head)checkHead(path,head,await this.revision(head.sha));
    const revision: Revision = {path, content, previous: head?.sha ?? null, at: new Date().toISOString()};
    const encoded = JSON.stringify(revision), sha = await digest(encoded);
    await this.bucket.put(revisionKey(sha), encoded);
    manifest.heads[path] = {sha, size: content === null ? 0 : new TextEncoder().encode(content).length, deleted: content === null};
    manifest.commit = await digest(JSON.stringify(manifest.heads));
    const result = await this.bucket.put(MANIFEST, JSON.stringify(manifest), {onlyIf: new Headers(etag ? {'If-Match': etag} : {'If-None-Match': '*'})});
    if (!result) throw new HttpError(409, 'Another vault edit was committed. Refresh and retry.');
    return {path, sha, commit: manifest.commit};
  }
  write(path: string, content: string, expectedSha: string | null) { return this.change(path, content, expectedSha); }
  async remove(path: string, expectedSha: string) {
    const {commit} = await this.change(path, null, expectedSha);
    return {path, deleted: true, commit};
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
}
