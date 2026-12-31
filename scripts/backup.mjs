import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'jsonc-parser';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const sha256Text = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const sha256Bytes = (buf) => createHash('sha256').update(buf).digest('hex');

function argFrom(argv, name) {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

export async function readDeployConfig(configPath = 'wrangler.r2.deploy.json', fsRead = (p) => readFile(p, 'utf8')) {
  try {
    return parse(await fsRead(configPath));
  } catch {
    return null;
  }
}

export async function discoverCredentials(/** @type {any} */ {
  argv = process.argv,
  env = process.env,
  config = undefined,
  home = homedir(),
  fsRead = (p) => readFile(p, 'utf8'),
} = {}) {
  const explicitServer = argFrom(argv, '--server') || env.OSE_SERVER || config?.vars?.PUBLIC_URL;
  const explicitToken = argFrom(argv, '--token') || env.OSE_SYNC_TOKEN;
  if (explicitServer && explicitToken && !String(explicitServer).includes('configure-before-deploy.example')) {
    return { server: String(explicitServer).replace(/\/$/, ''), deviceSyncToken: String(explicitToken).trim() };
  }
  const candidates = ['artifacts/connection.credentials.json'];
  if (config?.name) {
    candidates.push(join(home, '.obsidian-semantic-engine', config.name, 'credentials.json'));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(await fsRead(candidate));
      if (parsed?.server && parsed?.deviceSyncToken) {
        return { server: String(parsed.server).replace(/\/$/, ''), deviceSyncToken: String(parsed.deviceSyncToken).trim() };
      }
    } catch {}
  }
  return null;
}

export function pickLatestSnapshotKey(objects) {
  if (!Array.isArray(objects) || !objects.length) return null;
  const valid = objects.filter(o => o && typeof o.key === 'string' && o.key.includes('/backups/snapshot-'));
  if (!valid.length) return null;
  valid.sort((a, b) => {
    const ta = a.uploaded ? Date.parse(a.uploaded) || 0 : 0;
    const tb = b.uploaded ? Date.parse(b.uploaded) || 0 : 0;
    return (tb - ta) || b.key.localeCompare(a.key);
  });
  return valid[0].key;
}

async function readWranglerToken(home = homedir(), env = process.env, fsRead = (p) => readFile(p, 'utf8')) {
  if (env.CLOUDFLARE_API_TOKEN) return env.CLOUDFLARE_API_TOKEN;
  const candidates = [
    join(home, 'Library', 'Preferences', '.wrangler', 'config', 'default.toml'),
    join(home, '.config', '.wrangler', 'config', 'default.toml'),
    join(home, '.wrangler', 'config', 'default.toml'),
  ];
  for (const file of candidates) {
    try {
      const text = await fsRead(file);
      const match = text.match(/oauth_token\s*=\s*"([^"]+)"/);
      if (match?.[1]) return match[1];
    } catch {}
  }
  return null;
}

async function lookupLatestR2Snapshot({ bucket, scopePrefix, fetcher = fetch, runWhoami, home = homedir(), env = process.env, fsRead }) {
  const token = await readWranglerToken(home, env, fsRead);
  if (!token) return null;
  let accountId = env.CLOUDFLARE_ACCOUNT_ID || null;
  if (!accountId && runWhoami) {
    try {
      const out = await runWhoami();
      accountId = out.match(/│\s*[^│]+?\s*│\s*([a-f0-9]{32})\s*│/i)?.[1]?.trim() || null;
    } catch {}
  }
  if (!accountId) return null;
  const prefix = `${scopePrefix}/backups/snapshot-`;
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${encodeURIComponent(bucket)}/objects?prefix=${encodeURIComponent(prefix)}`;
  const res = await fetcher(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const body = await res.json();
  const list = Array.isArray(body?.result) ? body.result : Array.isArray(body?.result?.objects) ? body.result.objects : [];
  return pickLatestSnapshotKey(list);
}

/**
 * Resolves which backup metadata source to export:
 * - For Durable Object deployments (`VAULT_ENGINE === 'do'`), NEVER silently fall back
 *   to `vault/manifest.json` (which is absent on fresh v0.4+ vaults and frozen/stale
 *   on vaults migrated from v0.3). Instead:
 *   1. Honour explicit `--snapshot <r2-key>`.
 *   2. Trigger a fresh snapshot via `POST /api/backup/snapshot` when credentials exist.
 *   3. Otherwise discover the newest `${scopePrefix}/backups/snapshot-*` in R2.
 *   4. Fail closed with clear guidance if none is reachable (unless `--legacy-manifest` is set).
 */
export async function resolveBackupSource(/** @type {any} */ {
  argv = process.argv,
  env = process.env,
  config = undefined,
  bucket,
  scopePrefix,
  fetcher = fetch,
  runWhoami,
  home = homedir(),
  fsRead = (p) => readFile(p, 'utf8'),
}) {
  const explicitSnapshot = argFrom(argv, '--snapshot');
  if (explicitSnapshot) return { mode: 'snapshot', snapshotKey: explicitSnapshot };

  const forceLegacy = argv.includes('--legacy-manifest');
  if (forceLegacy) return { mode: 'manifest', snapshotKey: null };

  const isDoEngine = config?.vars?.VAULT_ENGINE === 'do' || argv.includes('--from-api');
  const creds = await discoverCredentials({ argv, env, config, home, fsRead });

  if (creds && (isDoEngine || argv.includes('--from-api'))) {
    const res = await fetcher(`${creds.server}/api/backup/snapshot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creds.deviceSyncToken}`, 'Content-Type': 'application/json' },
    });
    if (res.ok) {
      const exported = await res.json();
      if (exported?.key) return { mode: 'snapshot', snapshotKey: exported.key };
    } else if (argv.includes('--from-api')) {
      throw new Error(`Could not trigger DO backup snapshot (${res.status}).`);
    }
  } else if (argv.includes('--from-api') && !creds) {
    throw new Error('Could not find server credentials for --from-api. Pass --server <url> and OSE_SYNC_TOKEN, or --snapshot <r2-key>.');
  }

  const latestR2Key = await lookupLatestR2Snapshot({ bucket, scopePrefix, fetcher, runWhoami, home, env, fsRead });
  if (latestR2Key) return { mode: 'snapshot', snapshotKey: latestR2Key };

  if (isDoEngine) {
    throw new Error(
      'This deployment uses VaultCoordinator Durable Objects (VAULT_ENGINE=do); refusing to fall back to a missing or stale legacy vault/manifest.json. ' +
      'Pass OSE_SYNC_TOKEN=<device-token> (to export a fresh live snapshot), --snapshot <r2-backup-key>, or --legacy-manifest if intentionally exporting pre-0.4 data.'
    );
  }

  return { mode: 'manifest', snapshotKey: null };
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

export async function runBackupCli(argv = process.argv) {
  const configPath = argFrom(argv, '--config') || 'wrangler.r2.deploy.json';
  const config = await readDeployConfig(configPath);
  const bucket = argFrom(argv, '--bucket') || config?.r2_buckets?.find(b => b.binding === 'VAULT_R2')?.bucket_name;
  if (!bucket) {
    throw new Error('Could not find VAULT_R2 in wrangler.r2.deploy.json. Pass --bucket <bucket-name>.');
  }

  const allHistory = argv.includes('--all-history');
  const includeAttachments = !argv.includes('--no-attachments');
  const tenantId = argFrom(argv, '--tenant') || 'default';
  const vaultId = argFrom(argv, '--vault') || 'default';
  const scopePrefix = `tenants/${tenantId}/vaults/${vaultId}`;
  const isDefault = tenantId === 'default' && vaultId === 'default';
  const today = new Date().toISOString().slice(0, 10);
  const outDir = resolve(argFrom(argv, '--out') || join(homedir(), 'Backups', `${bucket}-${today}`));
  const revDir = join(outDir, 'revisions');
  const attDir = join(outDir, 'attachments');
  const notesDir = join(outDir, 'notes');

  const resolved = await resolveBackupSource({
    argv,
    config,
    bucket,
    scopePrefix,
    runWhoami: async () => {
      const { stdout } = await execFileAsync(process.execPath, [cli, 'whoami'], {
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      });
      return stdout;
    },
  });

  await mkdir(revDir, { recursive: true, mode: 0o700 });
  await mkdir(attDir, { recursive: true, mode: 0o700 });
  await mkdir(notesDir, { recursive: true, mode: 0o700 });

  const snapshotKey = resolved.snapshotKey;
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBackupCli().catch(err => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
