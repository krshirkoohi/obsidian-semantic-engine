import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const sha256Text = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const sha256Bytes = (buf) => createHash('sha256').update(buf).digest('hex');

function arg(name) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function resolveBucket() {
  const explicit = arg('--bucket');
  if (explicit) return explicit;
  try {
    const cfg = parse(await readFile('wrangler.r2.deploy.json', 'utf8'));
    const bucket = cfg?.r2_buckets?.find(b => b.binding === 'VAULT_R2')?.bucket_name;
    if (bucket) return bucket;
  } catch {}
  throw new Error('Could not find VAULT_R2 in wrangler.r2.deploy.json. Pass --bucket <bucket-name>.');
}

async function fetchObject(bucket, key, dest) {
  await execFileAsync(process.execPath, [cli, 'r2', 'object', 'get', `${bucket}/${key}`, '--remote', '--file', dest], {
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
  });
}

async function fetchWithFallback(bucket, keys, dest) {
  let lastErr;
  for (const key of keys) {
    try {
      await fetchObject(bucket, key, dest);
      return key;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

const bucket = await resolveBucket();
const allHistory = process.argv.includes('--all-history');
const includeAttachments = !process.argv.includes('--no-attachments');
const tenantId = arg('--tenant') || 'default';
const vaultId = arg('--vault') || 'default';
const scopePrefix = `tenants/${tenantId}/vaults/${vaultId}`;
const isDefault = tenantId === 'default' && vaultId === 'default';
const today = new Date().toISOString().slice(0, 10);
const outDir = resolve(arg('--out') || join(homedir(), 'Backups', `${bucket}-${today}`));
const revDir = join(outDir, 'revisions');
const attDir = join(outDir, 'attachments');
const notesDir = join(outDir, 'notes');

await mkdir(revDir, { recursive: true, mode: 0o700 });
await mkdir(attDir, { recursive: true, mode: 0o700 });
await mkdir(notesDir, { recursive: true, mode: 0o700 });

let snapshotKey = arg('--snapshot');
if (!snapshotKey && process.argv.includes('--from-api')) {
  const saved = JSON.parse(await readFile('artifacts/connection.credentials.json', 'utf8'));
  const res = await fetch(saved.server + '/api/backup/snapshot', {
    method: 'POST',
    headers: { Authorization: `Bearer ${saved.deviceSyncToken}`, 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(`Could not trigger DO backup snapshot (${res.status}).`);
  const exported = await res.json();
  snapshotKey = exported.key;
}

let noteHeads = [];
let attachmentHeads = [];
let commitLabel = '';

if (snapshotKey) {
  const snapPath = join(outDir, 'snapshot.json');
  await fetchObject(bucket, snapshotKey, snapPath);
  const envelope = JSON.parse(await readFile(snapPath, 'utf8'));
  if (sha256Text(JSON.stringify(envelope.payload)) !== envelope.checksum) {
    throw new Error('DO backup snapshot failed SHA-256 integrity check.');
  }
  commitLabel = `seq-${envelope.payload.head_seq}`;
  for (const h of envelope.payload.heads || []) {
    if (h.kind === 'attachment') attachmentHeads.push([h.path, { sha: h.sha, deleted: Boolean(h.deleted) }]);
    else noteHeads.push([h.path, { sha: h.sha, deleted: Boolean(h.deleted) }]);
  }
} else {
  const manifestPath = join(outDir, 'manifest.json');
  await fetchObject(bucket, 'vault/manifest.json', manifestPath);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  commitLabel = manifest.commit;
  noteHeads = Object.entries(manifest.heads || {});
  attachmentHeads = Object.entries(manifest.attachments || {});
}

// 1. Download and SHA-256 verify all Markdown revisions
const queued = new Set(noteHeads.map(([, h]) => h.sha));
const queue = [...queued];
let downloaded = 0, verified = 0, failed = 0;

async function revWorker() {
  while (queue.length) {
    const sha = queue.shift();
    const dest = join(revDir, sha + '.json');
    try {
      if (!existsSync(dest)) {
        const candidates = [`${scopePrefix}/revisions/${sha}.json`, ...(isDefault ? [`vault/revisions/${sha}.json`] : [])];
        await fetchWithFallback(bucket, candidates, dest);
        downloaded++;
      }
      const raw = await readFile(dest, 'utf8');
      if (sha256Text(raw) !== sha) throw new Error(`Integrity mismatch for revision ${sha}`);
      verified++;
      if (allHistory) {
        const rev = JSON.parse(raw);
        if (rev.previous && !queued.has(rev.previous)) {
          queued.add(rev.previous);
          queue.push(rev.previous);
        }
      }
    } catch (e) {
      failed++;
      console.error(`Failed revision ${sha}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

await Promise.all(Array.from({ length: 10 }, () => revWorker()));
if (failed > 0) throw new Error(`Backup finished with ${failed} failed revisions.`);

// 2. Download and SHA-256 verify active PDF/image attachment blobs
let attDownloaded = 0, attVerified = 0, attFailed = 0;
if (includeAttachments && attachmentHeads.length) {
  const attQueue = [...new Set(attachmentHeads.filter(([, h]) => !h.deleted).map(([, h]) => h.sha))];
  async function attWorker() {
    while (attQueue.length) {
      const sha = attQueue.shift();
      const dest = join(attDir, sha);
      try {
        if (!existsSync(dest)) {
          const candidates = [`${scopePrefix}/attachments/${sha}`, ...(isDefault ? [`vault/attachments/${sha}`] : [])];
          await fetchWithFallback(bucket, candidates, dest);
          attDownloaded++;
        }
        const buf = await readFile(dest);
        if (sha256Bytes(buf) !== sha) throw new Error(`Integrity mismatch for attachment ${sha}`);
        attVerified++;
      } catch (e) {
        attFailed++;
        console.error(`Failed attachment ${sha}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, () => attWorker()));
  if (attFailed > 0) throw new Error(`Backup finished with ${attFailed} failed attachments.`);
}

// 3. Export plain active Markdown notes and active attachments for offline reading / vault recovery
let exportedNotes = 0;
for (const [notePath, head] of noteHeads) {
  if (head.deleted) continue;
  const rev = JSON.parse(await readFile(join(revDir, head.sha + '.json'), 'utf8'));
  if (typeof rev.content !== 'string') continue;
  const target = join(notesDir, notePath);
  if (!target.startsWith(notesDir + '/')) continue;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, rev.content, 'utf8');
  exportedNotes++;
}

let exportedAttachments = 0;
if (includeAttachments) {
  for (const [attPath, head] of attachmentHeads) {
    if (head.deleted) continue;
    const src = join(attDir, head.sha);
    if (!existsSync(src)) continue;
    const target = join(notesDir, attPath);
    if (!target.startsWith(notesDir + '/')) continue;
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, await readFile(src));
    exportedAttachments++;
  }
}

console.log(`Backup complete: ${outDir}`);
console.log(`Source: ${snapshotKey || 'vault/manifest.json'} (${commitLabel})`);
console.log(`Revisions verified: ${verified} (${downloaded} downloaded) | Active notes exported: ${exportedNotes}`);
console.log(`Attachments verified: ${attVerified} (${attDownloaded} downloaded) | Active attachments exported: ${exportedAttachments}`);
