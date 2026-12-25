import { openVault } from './vault';
import { R2Vault } from './r2';
import { DurableVaultClient } from './vault-client';
import { parseNote, resolveLink } from './markdown';
import type { Env } from './types';
import { digest, MAX_NOTE_BYTES, type RemoteAttachment } from '../shared';
import { classifyQuotaError, nextUtcResetMs } from '../shared-updates';
const MODEL = '@cf/baai/bge-small-en-v1.5';
const VECTOR_DIMS = 384;
// Workers Free Vectorize allowance: 5 million stored vector dimensions per account.
const FREE_VECTOR_DIMENSIONS = 5_000_000;
export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  const result = await env.AI.run(MODEL, { text: texts }) as { data: number[][] };
  if (!Array.isArray(result?.data) || result.data.length !== texts.length || result.data.some(v => v.length !== 384 || v.some(x => !Number.isFinite(x)))) throw new Error('Embedding service returned an invalid shape.');
  return result.data;
}
async function state(env: Env, key: string, value: unknown) {
  await env.DB.prepare('INSERT OR REPLACE INTO state(key,value) VALUES (?,?)').bind(key, JSON.stringify(value)).run();
}
// Workers Free allows 100,000 D1 rows written per account per UTC day. Keep an
// approximate running count so a large import pauses well before the hard limit
// and resumes after the 00:00 UTC reset instead of failing with code 7500.
export const DAILY_WRITE_BUDGET = 80_000;
const utcDay = () => new Date().toISOString().slice(0, 10);
async function writesToday(env: Env): Promise<number> {
  const row = await env.DB.prepare('SELECT value FROM state WHERE key=?').bind(`writes:${utcDay()}`).first<{value: string}>();
  return row ? Number(JSON.parse(row.value)) || 0 : 0;
}
async function recordWrites(env: Env, rows: number) {
  if (rows <= 0) return;
  const day = utcDay();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO state(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+? AS TEXT)`).bind(`writes:${day}`, String(rows), rows),
    env.DB.prepare("DELETE FROM state WHERE key LIKE 'writes:%' AND key<>?").bind(`writes:${day}`),
  ]);
}
// Rough rows written per indexed chunk: chunks row + 2 indexes, FTS5 trigger
// shadow rows, vector_gc insert/delete, and the matching deletes on reindex.
const ROWS_PER_CHUNK = 12;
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
  for (let i = 0; i < parsed.chunks.length; i += 20) {
    const part = parsed.chunks.slice(i, i + 20);
    const metadata = JSON.stringify({tags:parsed.tags,aliases:parsed.aliases,properties:parsed.properties}).slice(0,200);
    const vectors = await embed(env, part.map(c => `${parsed.title.slice(0, 80)}\n${c.heading.slice(0, 80)}\n${metadata}\n${c.content}`));
    await env.VECTORIZE.upsert(part.map((c, j) => ({ id: c.id, values: vectors[j] })));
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
  return parsed.chunks.length * ROWS_PER_CHUNK + parsed.links.length * 2 + 10;
}
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
async function indexAttachment(env: Env, att: RemoteAttachment, commit: string) {
  const filename = att.path.split('/').pop() || att.path;
  const title = filename.replace(/\.[^.]+$/, '') || filename;
  const folder = att.path.includes('/') ? att.path.slice(0, att.path.lastIndexOf('/')) : '';
  const summary = `${title} (${att.type} attachment${folder ? ` in ${folder}` : ''}, ${formatBytes(att.size)}). Stored in vault; binary contents are not indexed.`;
  const chunkId = await digest(`${att.path}\x00${att.sha}\x000`);
  const tags = [att.type.toLowerCase(), 'attachment'];
  const props = { attachment: true, file_type: att.type, mime: att.mime, size_bytes: att.size };
  const vectors = await embed(env, [`${title.slice(0, 80)}\n${att.type} attachment\n${summary}`]);
  await env.VECTORIZE.upsert([{ id: chunkId, values: vectors[0] }]);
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
}
async function collectGarbage(env: Env, limit = 1000) {
  const ids = await env.DB.prepare('SELECT id FROM vector_gc LIMIT ?').bind(limit).all<{id: string}>();
  if (!ids.results.length) return;
  await env.VECTORIZE.deleteByIds(ids.results.map(x => x.id));
  await env.DB.batch(ids.results.map(x => env.DB.prepare('DELETE FROM vector_gc WHERE id=?').bind(x.id)));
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
async function syncMirrorFromOutbox(env: Env, vault: DurableVaultClient) {
  const started = Date.now();
  const used = await writesToday(env);
  if (used >= DAILY_WRITE_BUDGET) {
    // Pause until the 00:00 UTC reset; the next day's cron resumes indexing.
    return { budget_paused: true, writes_today: used, processed: 0, failed_this_batch: 0, complete: false, continue: false };
  }
  const batch = await vault.outbox(8);
  if (!batch.items.length) {
    // Nothing due now (idle, or every pending item is in retry backoff): write nothing
    // and do not re-arm the 30 s alarm. The cron picks up retries when they are due.
    const idleRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM notes WHERE active=1').first<{n: number}>();
    const idleIndexed = idleRow?.n ?? 0;
    return { idle: true, source_commit: String(batch.head_seq), source_notes: idleIndexed + batch.total_pending, indexed_notes: idleIndexed, remaining: batch.total_pending, processed: 0, failed_this_batch: 0, complete: batch.total_pending === 0, continue: false };
  }
  let estimatedRows = 0;
  const changedPaths = new Set<string>();
  let processed = 0, failed = 0;
  let quotaDeferred = false;
  let deferredUntilMs: number | null = batch.next_retry_at ?? null;
  for (const item of batch.items) {
    if (Date.now() - started > 20000) break;
    try {
      if (item.old_path) {
        await retire(env, item.old_path, true);
        changedPaths.add(item.old_path);
      }
      if (item.deleted) {
        await retire(env, item.path, true);
      } else if (item.kind === 'attachment') {
        const atts = (await vault.listAttachments()).attachments;
        const att = atts.find(a => a.path === item.path);
        if (att) await indexAttachment(env, att, String(batch.head_seq));
      } else {
        const existing = await env.DB.prepare('SELECT sha FROM notes WHERE path=? AND active=1').bind(item.path).first<{sha: string}>();
        if (!item.old_path && existing?.sha === item.sha) {
          // Same revision already indexed (re-upload, snapshot rebuild, retry): skip all writes.
          await vault.ackOutbox(item.seq);
          processed++;
          continue;
        }
        const content = await vault.blob(item.sha);
        if (new TextEncoder().encode(content).length > MAX_NOTE_BYTES) throw new Error('Note is too large.');
        estimatedRows += await indexNote(env, item.path, item.sha, String(batch.head_seq), content, false);
      }
      estimatedRows += 8;
      changedPaths.add(item.path);
      await vault.ackOutbox(item.seq);
      processed++;
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : 'Index failed.';
      const quotaKind = classifyQuotaError(err);
      if (quotaKind) {
        const deferUntil = quotaKind === 'daily_quota' ? nextUtcResetMs() : Date.now() + 15 * 60_000;
        const userMessage = quotaKind === 'daily_quota'
          ? 'Cloudflare Free-tier daily quota reached. Indexing is paused and will resume automatically after 00:00 UTC.'
          : 'Cloudflare rate limit reached. Indexing is paused and will retry automatically in 15 minutes.';
        await env.DB.prepare('INSERT OR REPLACE INTO index_errors(path,sha,error,attempted_at) VALUES(?,?,?,?)')
          .bind(item.path, item.sha, userMessage, new Date().toISOString())
          .run()
          .catch(() => {});
        await vault.failOutbox(item.seq, msg, { preserve_attempts: true, defer_until_ms: deferUntil });
        quotaDeferred = true;
        deferredUntilMs = deferredUntilMs ? Math.min(deferredUntilMs, deferUntil) : deferUntil;
        // Stop immediately on quota/rate-limit exhaustion instead of burning retries on remaining batch items.
        break;
      }
      await env.DB.prepare('INSERT OR REPLACE INTO index_errors(path,sha,error,attempted_at) VALUES(?,?,?,?)')
        .bind(item.path, item.sha, 'Could not index this revision. Check note size/YAML and Cloudflare AI/Vectorize bindings.', new Date().toISOString())
        .run();
      await vault.failOutbox(item.seq, msg);
    }
  }
  if (changedPaths.size > 0) await updateLinksForPaths(env, [...changedPaths]);
  let gcPending = false;
  try { await collectGarbage(env, 200); } catch { gcPending = true; }
  const remaining = Math.max(0, batch.total_pending - processed);
  const readyRemaining = Math.max(0, (batch.ready_pending ?? batch.total_pending) - processed - failed);
  const deferredCount = (batch.deferred_count ?? 0) + (quotaDeferred ? 1 : 0);
  const indexedRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM notes WHERE active=1').first<{n: number}>();
  const indexedNotes = indexedRow?.n ?? 0;
  const report = {
    source_commit: String(batch.head_seq),
    source_notes: indexedNotes + remaining,
    indexed_notes: indexedNotes,
    remaining,
    deferred_count: deferredCount,
    dead_letter_count: batch.dead_letter_count ?? 0,
    quota_deferred: quotaDeferred || deferredCount > 0,
    next_retry_at: deferredUntilMs ? new Date(deferredUntilMs).toISOString() : null,
    failed_this_batch: failed,
    processed,
    last_attempt: new Date().toISOString(),
    gc_pending: gcPending,
    complete: remaining === 0,
  };
  try {
    await state(env, 'sync', report);
    if (!remaining) await state(env, 'last_complete', { commit: String(batch.head_seq), at: new Date().toISOString() });
    await env.DB.prepare("DELETE FROM state WHERE key='last_error'").run();
    await recordWrites(env, estimatedRows + changedPaths.size * 4 + 6);
  } catch (err) {
    if (!quotaDeferred && !classifyQuotaError(err)) throw err;
  }
  // Only re-arm the fast alarm while real progress is being made and no quota pause is in
  // force; items waiting in backoff or quota deferral are retried by the cron instead.
  return { ...report, continue: !quotaDeferred && processed > 0 && readyRemaining > 0 };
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
  const rows = await env.DB.prepare('SELECT key,value FROM state').all<{key: string; value: string}>();
  const errors = await env.DB.prepare('SELECT path,error,attempted_at FROM index_errors ORDER BY attempted_at DESC LIMIT 20').all();
  const chunkRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM chunks').first<{n: number}>();
  const storedVectors = chunkRow?.n ?? 0;
  const vector_capacity = {
    stored_vectors: storedVectors,
    stored_dimensions: storedVectors * VECTOR_DIMS,
    free_tier_dimensions: FREE_VECTOR_DIMENSIONS,
    percent_used: Math.round((storedVectors * VECTOR_DIMS / FREE_VECTOR_DIMENSIONS) * 1000) / 10,
    warning: storedVectors * VECTOR_DIMS >= FREE_VECTOR_DIMENSIONS * 0.8
      ? 'Vectorize storage is above 80% of the Workers Free allowance (5M dimensions, about 13,000 chunks). New notes may fail to index once it is full.'
      : undefined,
  };
  return { ...Object.fromEntries(rows.results.filter(r => !r.key.startsWith('writes:')).map(r => [r.key, JSON.parse(r.value)])), writes_today: await writesToday(env), daily_write_budget: DAILY_WRITE_BUDGET, vector_capacity, errors: errors.results, vector_consistency: 'eventual', freshness_note: 'Search reflects the indexed snapshot. Use get_note for the current vault revision.' };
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
        await state(this.env, 'last_error', { at: new Date().toISOString(), message: 'Mirror refresh failed. Check vault storage access and Cloudflare bindings.' });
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
