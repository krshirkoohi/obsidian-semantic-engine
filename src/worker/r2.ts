import { HttpError, included, notePath, validateMarkdown, digest, type RemoteNote } from '../shared';
import type { Env } from './types';

type Head = { sha: string; size: number; deleted: boolean };
type Manifest = { commit: string; heads: Record<string, Head> };
type Revision = { path: string; content: string | null; previous: string | null; at: string };
const MANIFEST = 'vault/manifest.json';
const validSha = (sha: string) => /^[a-f0-9]{64}$/.test(sha);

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
  private async change(path: string, content: string | null, expected: string | null) {
    this.allowed(path);
    if (content !== null) validateMarkdown(content);
    if (expected !== null && !validSha(expected)) throw new HttpError(400, 'A valid expected revision is required.');
    const {manifest, etag} = await this.snapshot(), head = manifest.heads[path];
    if ((head && !head.deleted ? head.sha : null) !== expected || (content === null && expected === null)) throw new HttpError(409, 'The note changed on another device. Refresh before editing.');
    if (content !== null && Object.entries(manifest.heads).some(([p,h]) => !h.deleted && p !== path && p.toLowerCase() === path.toLowerCase())) throw new HttpError(409, 'A note with this filename already exists (ignoring case).');
    if (content !== null && (!head || head.deleted) && Object.values(manifest.heads).filter(h=>!h.deleted).length >= 5000) throw new HttpError(413, 'This release supports at most 5,000 active Markdown notes.');
    const revision: Revision = {path, content, previous: head?.sha ?? null, at: new Date().toISOString()};
    const encoded = JSON.stringify(revision), sha = await digest(encoded);
    await this.bucket.put('vault/revisions/' + sha + '.json', encoded);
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
