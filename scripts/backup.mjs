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
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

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

const bucket = await resolveBucket();
const allHistory = process.argv.includes('--all-history');
const today = new Date().toISOString().slice(0, 10);
const outDir = resolve(arg('--out') || join(homedir(), 'Backups', `${bucket}-${today}`));
const revDir = join(outDir, 'revisions');
const notesDir = join(outDir, 'notes');

await mkdir(revDir, { recursive: true, mode: 0o700 });
await mkdir(notesDir, { recursive: true, mode: 0o700 });

const manifestPath = join(outDir, 'manifest.json');
await fetchObject(bucket, 'vault/manifest.json', manifestPath);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const heads = Object.entries(manifest.heads || {});

const queued = new Set(heads.map(([, h]) => h.sha));
const queue = [...queued];
let downloaded = 0, verified = 0, failed = 0;

async function worker() {
  while (queue.length) {
    const sha = queue.shift();
    const dest = join(revDir, sha + '.json');
    try {
      if (!existsSync(dest)) {
        await fetchObject(bucket, `vault/revisions/${sha}.json`, dest);
        downloaded++;
      }
      const raw = await readFile(dest, 'utf8');
      if (sha256(raw) !== sha) throw new Error(`Integrity mismatch for ${sha}`);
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

await Promise.all(Array.from({ length: 10 }, () => worker()));
if (failed > 0) throw new Error(`Backup finished with ${failed} failed revisions.`);

// Export active Markdown notes for direct offline reading or vault recovery.
let exported = 0;
for (const [notePath, head] of heads) {
  if (head.deleted) continue;
  const rev = JSON.parse(await readFile(join(revDir, head.sha + '.json'), 'utf8'));
  if (typeof rev.content !== 'string') continue;
  const target = join(notesDir, notePath);
  if (!target.startsWith(notesDir + '/')) continue;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, rev.content, 'utf8');
  exported++;
}

console.log(`Backup complete: ${outDir}`);
console.log(`Commit: ${manifest.commit}`);
console.log(`Revisions verified: ${verified} (${downloaded} downloaded) | Active Markdown notes exported: ${exported}`);
