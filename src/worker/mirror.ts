import { openVault } from './vault';
import { R2Vault } from './r2';
import { DurableVaultClient } from './vault-client';
import type { IndexQueueStatus } from './vault-do';
import { parseNote, resolveLink } from './markdown';
import type { Env } from './types';
import { digest, MAX_NOTE_BYTES, type RemoteAttachment } from '../shared';
import { classifyQuotaError, nextUtcResetMs } from '../shared-updates';
const MODEL = '@cf/baai/bge-small-en-v1.5';
export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  const result = await env.AI.run(MODEL, { text: texts }) as { data: number[][] };
  if (!Array.isArray(result?.data) || result.data.length !== texts.length || result.data.some(v => v.length !== 384 || v.some(x => !Number.isFinite(x)))) throw new Error('Embedding service returned an invalid shape.');
  return result.data;
}
async function state(env: Env, key: string, value: unknown) {
  await env.DB.prepare('INSERT OR REPLACE INTO state(key,value) VALUES (?,?)').bind(key, JSON.stringify(value)).run();
}
async function retire(env: Env, path: string, remove: boolean) {
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO vector_gc(id) SELECT id FROM chunks WHERE path=?').bind(path),
    env.DB.prepare('DELETE FROM chunks WHERE path=?').bind(path),
    env.DB.prepare('DELETE FROM raw_links WHERE source=?').bind(path),
    env.DB.prepare('DELETE FROM links WHERE source=? OR target=?').bind(path, path),
    env.DB.prepare(remove ? 'DELETE FROM notes WHERE path=?' : 'UPDATE notes SET active=0 WHERE path=?').bind(path),
    env.DB.prepare('DELETE FROM index_errors WHERE path=?').bind(path),
  ]);
}
async function indexNote(env: Env, path: string, sha: string, commit: string, content: string, storeContent = true) {
  const parsed = await parseNote(path, sha, content);
  // Each model input is bounded below the 512-token model context for ordinary prose.
  // Unusually dense text can still be token-truncated by the model; full text stays in R2/D1.
  const pendingVectors: { id: string; values: number[] }[][] = [];
  for (let i = 0; i < parsed.chunks.length; i += 20) {
    const part = parsed.chunks.slice(i, i + 20);
    const metadata = JSON.stringify({tags:parsed.tags,aliases:parsed.aliases,properties:parsed.properties}).slice(0,200);
    const vectors = await embed(env, part.map(c => `${parsed.title.slice(0, 80)}\n${c.heading.slice(0, 80)}\n${metadata}\n${c.content}`));
    const items = part.map((c, j) => ({ id: c.id, values: vectors[j] }));
    if (storeContent) await env.VECTORIZE.upsert(items);
    else pendingVectors.push(items);
  }
  const storedContent = storeContent ? content : '';
  const queries = [
    env.DB.prepare('INSERT OR IGNORE INTO vector_gc(id) SELECT id FROM chunks WHERE path=?').bind(path),
    env.DB.prepare('DELETE FROM chunks WHERE path=?').bind(path),
    env.DB.prepare(`INSERT OR REPLACE INTO notes(path,sha,source_commit,title,content,properties,tags,aliases,date,date_source,indexed_at,active) VALUES(?,?,?,?,?,?,?,?,?,?,?,1)`).bind(path, sha, commit, parsed.title, storedContent, JSON.stringify(parsed.properties), JSON.stringify(parsed.tags), JSON.stringify(parsed.aliases), parsed.date, parsed.dateSource, new Date().toISOString()),
    ...parsed.chunks.map(c => env.DB.prepare('INSERT INTO chunks(id,path,heading,content,line_start,line_end) VALUES(?,?,?,?,?,?)').bind(c.id, path, c.heading, c.content, c.lineStart, c.lineEnd)),
    env.DB.prepare('DELETE FROM raw_links WHERE source=?').bind(path),
    ...parsed.links.map(target => env.DB.prepare('INSERT OR IGNORE INTO raw_links(source,target) VALUES (?,?)').bind(path, target)),
    env.DB.prepare('DELETE FROM index_errors WHERE path=?').bind(path),
    // A retried version can have the same chunk ids as the previous version.
    ...parsed.chunks.map(c => env.DB.prepare('DELETE FROM vector_gc WHERE id=?').bind(c.id)),
  ];
  await env.DB.batch(queries);
  // For the durable outbox, record chunk IDs before publishing vectors. If D1 rejects
  // its write, no orphan vectors are created; if vector publishing fails, the still
  // pending event retries it (or a later revision retires those recorded chunk IDs).
  for (const items of pendingVectors) await env.VECTORIZE.upsert(items);
}
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
async function indexAttachment(env: Env, att: RemoteAttachment, commit: string, durable = false) {
  const filename = att.path.split('/').pop() || att.path;
  const title = filename.replace(/\.[^.]+$/, '') || filename;
  const folder = att.path.includes('/') ? att.path.slice(0, att.path.lastIndexOf('/')) : '';
  const summary = `${title} (${att.type} attachment${folder ? ` in ${folder}` : ''}, ${formatBytes(att.size)}). Stored in vault; binary contents are not indexed.`;
  const chunkId = await digest(`${att.path}\x00${att.sha}\x000`);
  const tags = [att.type.toLowerCase(), 'attachment'];
  const props = { attachment: true, file_type: att.type, mime: att.mime, size_bytes: att.size };
  const vectors = await embed(env, [`${title.slice(0, 80)}\n${att.type} attachment\n${summary}`]);
  const items = [{ id: chunkId, values: vectors[0] }];
  if (!durable) await env.VECTORIZE.upsert(items);
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO vector_gc(id) SELECT id FROM chunks WHERE path=?').bind(att.path),
    env.DB.prepare('DELETE FROM chunks WHERE path=?').bind(att.path),
    env.DB.prepare(`INSERT OR REPLACE INTO notes(path,sha,source_commit,title,content,properties,tags,aliases,date,date_source,indexed_at,active) VALUES(?,?,?,?,?,?,?,?,?,?,?,1)`).bind(
      att.path, att.sha, commit, title, summary, JSON.stringify(props), JSON.stringify(tags), '[]', null, null, new Date().toISOString()
    ),
    env.DB.prepare('INSERT INTO chunks(id,path,heading,content,line_start,line_end) VALUES(?,?,?,?,?,?)').bind(chunkId, att.path, `${att.type} attachment`, summary, 1, 1),
    env.DB.prepare('DELETE FROM raw_links WHERE source=?').bind(att.path),
    env.DB.prepare('DELETE FROM index_errors WHERE path=?').bind(att.path),
    env.DB.prepare('DELETE FROM vector_gc WHERE id=?').bind(chunkId),
  ]);
  if (durable) await env.VECTORIZE.upsert(items);
}
async function collectGarbage(env: Env, limit = 1000) {
  const ids = await env.DB.prepare('SELECT id FROM vector_gc LIMIT ?').bind(limit + 1).all<{id: string}>();
  const batch = ids.results.slice(0, limit);
  if (!batch.length) return false;
  await env.VECTORIZE.deleteByIds(batch.map(x => x.id));
  await env.DB.batch(batch.map(x => env.DB.prepare('DELETE FROM vector_gc WHERE id=?').bind(x.id)));
  return ids.results.length > limit;
}
async function updateLinksForPaths(env: Env, changedPaths: string[]) {
  if (!changedPaths.length) return;
  const affectedSources = new Set<string>(changedPaths);
  const targetKeys = new Set<string>();
  for (const p of changedPaths) {
    targetKeys.add(p);
    targetKeys.add(p.replace(/\.md$/i, ''));
    const base = p.split('/').pop() || p;
    targetKeys.add(base);
    targetKeys.add(base.replace(/\.md$/i, ''));
  }
  const keys = [...targetKeys];
  for (let i = 0; i < keys.length; i += 40) {
    const part = keys.slice(i, i + 40);
    const incoming = await env.DB.prepare(`SELECT DISTINCT source FROM raw_links WHERE target IN (${part.map(() => '?').join(',')})`).bind(...part).all<{source: string}>();
    for (const r of incoming.results) affectedSources.add(r.source);
  }

  // Targeted lookups only (no full-table scan of `notes`): verify active sources and gather
  // candidate target rows strictly for the raw_links emitted by affectedSources.
  const sources = [...affectedSources];
  const activeSources = new Set<string>();
  for (let i = 0; i < sources.length; i += 40) {
    const part = sources.slice(i, i + 40);
    const rows = await env.DB.prepare(`SELECT path FROM notes WHERE active=1 AND path IN (${part.map(() => '?').join(',')})`).bind(...part).all<{path: string}>();
    for (const r of rows.results) activeSources.add(r.path);
  }

  const sourceRawLinks = new Map<string, string[]>();
  const neededTargets = new Set<string>();
  for (const src of activeSources) {
    const raw = await env.DB.prepare('SELECT target FROM raw_links WHERE source=?').bind(src).all<{target: string}>();
    const list = raw.results.map(r => r.target);
    sourceRawLinks.set(src, list);
    for (const t of list) neededTargets.add(t);
  }

  const paths = new Set<string>(activeSources);
  const aliases = new Map<string, string[]>();
  const seenCandidate = new Set<string>();
  const addCandidate = (n: { path: string; aliases: string }) => {
    if (seenCandidate.has(n.path)) return;
    seenCandidate.add(n.path);
    paths.add(n.path);
    for (const a of JSON.parse(n.aliases) as string[]) {
      aliases.set(a, [...(aliases.get(a) || []), n.path]);
    }
  };

  for (const rawTarget of neededTargets) {
    const clean = rawTarget.replace(/^\.\//, '');
    const withMd = clean.endsWith('.md') ? clean : clean + '.md';
    const base = (withMd.split('/').pop() || withMd);
    const exactOrSuffix = await env.DB.prepare(
      `SELECT path, aliases FROM notes WHERE active=1 AND (path = ? OR path = ? OR path LIKE ? OR aliases LIKE ?) LIMIT 25`
    )
      .bind(clean, withMd, `%/${base}`, `%${rawTarget}%`)
      .all<{ path: string; aliases: string }>();
    for (const row of exactOrSuffix.results) addCandidate(row);
  }

  const queries: D1PreparedStatement[] = [];
  for (const src of sources) {
    queries.push(env.DB.prepare('DELETE FROM links WHERE source=?').bind(src));
    if (!activeSources.has(src)) continue;
    for (const rawTarget of sourceRawLinks.get(src) || []) {
      const target = resolveLink(src, rawTarget, paths, aliases);
      if (target) queries.push(env.DB.prepare('INSERT OR IGNORE INTO links(source,target) VALUES(?,?)').bind(src, target));
    }
  }
  for (let i = 0; i < queries.length; i += 50) await env.DB.batch(queries.slice(i, i + 50));
}
function quotaRetryAt(err: unknown): number | null {
  const kind = classifyQuotaError(err);
  return kind === 'daily_quota' ? nextUtcResetMs() : kind === 'rate_limit' ? Date.now() + 15 * 60_000 : null;
}

function queueReport(queue: IndexQueueStatus, indexedNotes: number, processed: number, failed: number, gcPending: boolean) {
  const paused = queue.quota_pause_until !== null;
  const remaining = queue.total_pending + queue.dead_letter_count;
  return {
    source_commit: String(queue.head_seq),
    source_notes: queue.source_notes,
    indexed_notes: indexedNotes,
    remaining,
    deferred_count: paused ? queue.total_pending : queue.deferred_count,
    dead_letter_count: queue.dead_letter_count,
    quota_deferred: paused,
    next_retry_at: queue.next_retry_at === null ? null : new Date(queue.next_retry_at).toISOString(),
    failed_this_batch: failed,
    processed,
    last_attempt: new Date().toISOString(),
    gc_pending: gcPending,
    complete: remaining === 0 && !paused && !gcPending && indexedNotes === queue.source_notes,
  };
}

async function syncMirrorFromOutbox(env: Env, vault: DurableVaultClient) {
  const started = Date.now();
  const batch = await vault.outbox(8);
  const countIndexed = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM notes WHERE active=1').first<{n: number}>())?.n ?? 0;
  // This pause is stored in the authoritative vault DO, not in the failing D1
  // database. A cron, manual refresh, alarm, restart or new write cannot bypass it.
  if (batch.quota_pause_until !== null) {
    return { ...queueReport(batch, await countIndexed(), 0, 0, false), continue: false };
  }

  const changedPaths = new Set<string>();
  const ack: number[] = [];
  let processed = 0, failed = 0;
  let paused = false;
  let attachments: RemoteAttachment[] | undefined;
  for (const item of batch.items) {
    if (Date.now() - started > 20000) break;
    try {
      if (item.old_path && item.retire_old_path) {
        await retire(env, item.old_path, true);
        changedPaths.add(item.old_path);
      }
      // Do not replay an obsolete event. The current head (including its
      // tombstone) is indexed by its own event; a newer write queued while this
      // batch runs will leave the status incomplete until its event is processed.
      if (item.current) {
        if (item.deleted) {
          await retire(env, item.path, true);
        } else if (item.kind === 'attachment') {
          attachments ??= (await vault.listAttachments()).attachments;
          const att = attachments.find(a => a.path === item.path && a.sha === item.sha);
          if (att) await indexAttachment(env, att, String(item.seq), true);
          // A newer attachment mutation has its own pending event.
        } else {
          const content = await vault.blob(item.sha);
          if (new TextEncoder().encode(content).length > MAX_NOTE_BYTES) throw new Error('Note is too large.');
          await indexNote(env, item.path, item.sha, String(item.seq), content, false);
        }
        changedPaths.add(item.path);
      }
      ack.push(item.seq);
    } catch (err) {
      failed++;
      const message = err instanceof Error ? err.message : 'Index failed.';
      const retryAt = quotaRetryAt(err);
      if (retryAt !== null) {
        // Preserve attempts and pause the entire vault atomically in DO storage.
        // Do not attempt to record quota errors in the D1 database that just failed.
        await vault.failOutbox(item.seq, message, { preserve_attempts: true, defer_until_ms: retryAt });
        paused = true;
        break;
      }
      await vault.failOutbox(item.seq, message);
      try {
        await env.DB.prepare('INSERT OR REPLACE INTO index_errors(path,sha,error,attempted_at) VALUES(?,?,?,?)')
          .bind(item.path, item.sha, 'Could not index this revision. Check note size/YAML and Cloudflare AI/Vectorize bindings.', new Date().toISOString())
          .run();
      } catch (reportError) {
        const retryAt = quotaRetryAt(reportError);
        if (retryAt === null) throw reportError;
        await vault.pauseOutbox(retryAt);
        paused = true;
        break;
      }
    }
  }

  // Link updates are part of the event's durable work. If they fail or the
  // process stops here, every unacknowledged event is replayable after restart.
  // Batch acknowledgement also reduces DO subrequests on the free tier.
  if (!paused) {
    try {
      if (changedPaths.size) await updateLinksForPaths(env, [...changedPaths]);
      if (ack.length) {
        await vault.ackOutbox(ack);
        processed = ack.length;
      }
    } catch (err) {
      const retryAt = quotaRetryAt(err);
      if (retryAt === null) throw err;
      await vault.pauseOutbox(retryAt);
      failed++;
      paused = true;
    }
  }

  let gcPending = false;
  let gcMore = false;
  if (!paused) {
    try {
      gcMore = await collectGarbage(env, 200);
      gcPending = gcMore;
    } catch (err) {
      gcPending = true;
      const retryAt = quotaRetryAt(err);
      if (retryAt !== null) {
        await vault.pauseOutbox(retryAt);
        paused = true;
      }
    }
  }
  let queue = await vault.indexStatus();
  const indexedNotes = await countIndexed();
  let report = queueReport(queue, indexedNotes, processed, failed, gcPending);
  if (!paused && queue.quota_pause_until === null) {
    try {
      // Publish the successful checkpoint and status in a single D1 transaction.
      const statements = [env.DB.prepare('INSERT OR REPLACE INTO state(key,value) VALUES (?,?)').bind('sync', JSON.stringify(report))];
      if (report.complete) statements.push(env.DB.prepare('INSERT OR REPLACE INTO state(key,value) VALUES (?,?)')
        .bind('last_complete', JSON.stringify({ commit: String(queue.head_seq), at: report.last_attempt })));
      statements.push(env.DB.prepare("DELETE FROM state WHERE key='last_error'"));
      await env.DB.batch(statements);
    } catch (err) {
      const retryAt = quotaRetryAt(err);
      if (retryAt === null) throw err;
      await vault.pauseOutbox(retryAt);
      queue = await vault.indexStatus();
      report = queueReport(queue, indexedNotes, processed, failed, gcPending);
    }
  }
  return { ...report, continue: queue.quota_pause_until === null && (queue.ready_pending > 0 || gcMore) };
}
async function rebuildLinks(env: Env) {
  const notes = await env.DB.prepare('SELECT path,aliases FROM notes WHERE active=1').all<{path: string; aliases: string}>();
  const paths = new Set(notes.results.map(n => n.path)), aliases = new Map<string, string[]>();
  for (const n of notes.results) for (const a of JSON.parse(n.aliases) as string[]) aliases.set(a, [...(aliases.get(a) || []), n.path]);
  const raw = await env.DB.prepare('SELECT source,target FROM raw_links').all<{source: string; target: string}>();
  const queries = [env.DB.prepare('DELETE FROM links')];
  for (const link of raw.results) {
    const target = resolveLink(link.source, link.target, paths, aliases);
    if (paths.has(link.source) && target) queries.push(env.DB.prepare('INSERT OR IGNORE INTO links(source,target) VALUES(?,?)').bind(link.source, target));
  }
  await env.DB.batch(queries);
}
export async function syncMirror(env: Env) {
  const vault = openVault(env);
  if (vault instanceof DurableVaultClient) return syncMirrorFromOutbox(env, vault);
  const started = Date.now();
  const snapshot = await vault.list();
  const attList = vault instanceof R2Vault ? (await vault.listAttachments()).attachments : [];
  const attMap = new Map(attList.map(a => [a.path, a]));
  const allItems = [
    ...snapshot.notes.map(n => ({ path: n.path, sha: n.sha, size: n.size || 0, attachment: false as const })),
    ...attList.map(a => ({ path: a.path, sha: a.sha, size: a.size, attachment: true as const })),
  ];
  const old = await env.DB.prepare('SELECT path,sha,active FROM notes').all<{path: string; sha: string; active: number}>();
  const oldMap = new Map(old.results.map(n => [n.path, n]));
  const current = new Set(allItems.map(n => n.path));
  let retired = 0;
  for (const note of old.results) if (!current.has(note.path)) { await retire(env, note.path, true); retired++; }
  const pending = allItems.filter(n => oldMap.get(n.path)?.sha !== n.sha || !oldMap.get(n.path)?.active);
  // Hide superseded content as soon as its revision is known.
  for (const note of pending) if (oldMap.get(note.path)?.active) await env.DB.prepare('UPDATE notes SET active=0 WHERE path=?').bind(note.path).run();
  const errors = await env.DB.prepare('SELECT path,attempted_at FROM index_errors').all<{path: string; attempted_at: string}>();
  const errorMap = new Map(errors.results.map(e => [e.path, e.attempted_at]));
  for (const error of errors.results) if (!current.has(error.path)) await env.DB.prepare('DELETE FROM index_errors WHERE path=?').bind(error.path).run();
  pending.sort((a,b) => (errorMap.get(a.path) || '').localeCompare(errorMap.get(b.path) || ''));
  let processed = 0, failed = 0;
  for (const item of pending.slice(0, 8)) {
    if (Date.now() - started > 20000) break;
    try {
      if (item.attachment) {
        await indexAttachment(env, attMap.get(item.path)!, snapshot.commit);
      } else {
        if ((item.size || 0) > MAX_NOTE_BYTES) throw new Error('Note is too large.');
        const content = await vault.blob(item.sha);
        await indexNote(env, item.path, item.sha, snapshot.commit, content);
      }
      processed++;
    } catch {
      failed++;
      await env.DB.prepare('INSERT OR REPLACE INTO index_errors(path,sha,error,attempted_at) VALUES(?,?,?,?)').bind(item.path, item.sha, 'Could not index this revision. Check note size/YAML and Cloudflare AI/Vectorize bindings.', new Date().toISOString()).run();
    }
  }
  if (processed > 0 || retired > 0) await rebuildLinks(env);
  let gcPending = false;
  try { await collectGarbage(env); } catch { gcPending = true; }
  const remaining = pending.length - processed;
  const report = { source_commit: snapshot.commit, source_notes: allItems.length, indexed_notes: allItems.length - remaining, remaining, failed_this_batch: failed, processed, last_attempt: new Date().toISOString(), gc_pending: gcPending, complete: remaining === 0 };
  await state(env, 'sync', report);
  if (!remaining) await state(env, 'last_complete', { commit: snapshot.commit, at: new Date().toISOString() });
  await env.DB.prepare("DELETE FROM state WHERE key='last_error'").run();
  return { ...report, continue: pending.length > processed + failed };
}
export async function mirrorStatus(env: Env) {
  const durable = env.STORAGE_BACKEND === 'r2' && env.VAULT_ENGINE === 'do' && Boolean(env.VAULT);
  let saved: Record<string, any> = {};
  let errors: unknown[] = [];
  let mirrorReadable = true;
  try {
    const rows = await env.DB.prepare('SELECT key,value FROM state').all<{key: string; value: string}>();
    saved = Object.fromEntries(rows.results.map(r => [r.key, JSON.parse(r.value)]));
    errors = (await env.DB.prepare('SELECT path,error,attempted_at FROM index_errors ORDER BY attempted_at DESC LIMIT 20').all()).results;
  } catch (err) {
    if (!durable) throw err;
    mirrorReadable = false;
  }
  const status = { ...saved, errors, vector_consistency: 'eventual', freshness_note: 'Search reflects the indexed snapshot. Use get_note for the current vault revision.' };
  if (!durable) return status;

  // A failed D1 status write must never leave a falsely green status. Read the
  // durable queue and live head independently of D1. The D1 checkpoint remains
  // historical, rather than pretending it describes the newest source.
  try {
    const queue = await new DurableVaultClient(env).indexStatus();
    const paused = queue.quota_pause_until !== null;
    const remaining = queue.total_pending + queue.dead_letter_count;
    const checkpointMatches = saved.last_complete?.commit === String(queue.head_seq);
    const complete = mirrorReadable && checkpointMatches && saved.sync?.complete === true
      && remaining === 0 && !paused && !saved.sync?.gc_pending && !saved.last_error
      && saved.sync?.indexed_notes === queue.source_notes;
    return {
      ...status,
      sync: {
        ...saved.sync,
        source_commit: String(queue.head_seq),
        source_notes: queue.source_notes,
        remaining,
        deferred_count: paused ? queue.total_pending : queue.deferred_count,
        dead_letter_count: queue.dead_letter_count,
        quota_deferred: paused,
        next_retry_at: queue.next_retry_at === null ? null : new Date(queue.next_retry_at).toISOString(),
        freshness_unknown: !mirrorReadable,
        complete,
      },
    };
  } catch {
    return {
      ...status,
      sync: { ...saved.sync, remaining: null, deferred_count: null, dead_letter_count: null,
        quota_deferred: null, next_retry_at: null, freshness_unknown: true, complete: false },
    };
  }
}
export class MirrorCoordinator {
  private active: Promise<unknown> | null = null;
  private queued: Promise<unknown> | null = null;
  constructor(private ctx: DurableObjectState, private env: Env) {}
  private execute() {
    return (async () => {
      try {
        const result = await syncMirror(this.env);
        if (result.continue) await this.ctx.storage.setAlarm(Date.now() + 30000);
        return result;
      } catch {
        await state(this.env, 'last_error', { at: new Date().toISOString(), message: 'Mirror refresh failed. Check vault storage access and Cloudflare bindings.' }).catch(() => {});
        throw new Error('Mirror refresh failed.');
      }
    })();
  }
  private run(): Promise<unknown> {
    if (!this.active) {
      const task = this.execute();
      this.active = task.finally(() => { this.active = null; });
      return task;
    }
    if (!this.queued) {
      const next = this.active.catch(() => {}).then(() => {
        this.queued = null;
        return this.run();
      });
      this.queued = next;
    }
    return this.queued;
  }
  async fetch() { try { return Response.json(await this.run()); } catch { return Response.json({ error: 'Mirror refresh failed.' }, { status: 503 }); } }
  async alarm() { await this.run(); }
}
