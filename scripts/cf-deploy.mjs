import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'jsonc-parser';

function parseLatestVersionId(stdout) {
  const m = stdout.match(/Version ID:\s*([a-f0-9-]{36})/i) || stdout.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
  return m ? m[1] : null;
}

function parseDeployedUrl(stdout) {
  const m = stdout.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i);
  return m ? m[0] : null;
}

/**
 * Automated, zero-terminal Cloudflare deployment and update pipeline:
 * 1. Records current deployed version ID (for automatic rollback).
 * 2. Backs up vault/manifest.json inside R2 before changing anything.
 * 3. Ensures the 384-dim cosine Vectorize index exists (idempotent).
 * 4. Runs D1 schema migrations automatically.
 * 5. Deploys the Worker.
 * 6. Verifies /health; rolls back automatically if the health check fails.
 */
export async function runSafeDeploy(deps, opts) {
  const cfgArgs = ['--config', opts.configPath];

  // 1. Capture previous deployment version ID if this is an update.
  const listRes = deps.runWrangler(['deployments', 'list', ...cfgArgs]);
  const previousVersion = listRes.ok ? parseLatestVersionId(listRes.stdout) : null;
  if (previousVersion) deps.log(`Recorded previous version for rollback: ${previousVersion}`);

  // 2. Pre-update manifest backup inside the owner's private R2 bucket.
  let backedUp = false;
  if (opts.r2Bucket) {
    const tmpBackup = `/tmp/ose-manifest-backup-${Date.now()}.json`;
    const getRes = deps.runWrangler(['r2', 'object', 'get', `${opts.r2Bucket}/vault/manifest.json`, '--remote', '--file', tmpBackup]);
    if (getRes.ok) {
      const backupKey = `${opts.r2Bucket}/vault/backups/pre-update-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      const putRes = deps.runWrangler(['r2', 'object', 'put', backupKey, '--remote', '--file', tmpBackup]);
      backedUp = putRes.ok;
      if (backedUp) deps.log(`Backed up vault manifest to ${backupKey}`);
    }
  }

  // 3. Ensure Vectorize index exists (384 dimensions, cosine for bge-small-en-v1.5).
  if (opts.vectorizeIndex) {
    const vecRes = deps.runWrangler(['vectorize', 'create', opts.vectorizeIndex, '--dimensions=384', '--metric=cosine']);
    if (!vecRes.ok && !/already exists|duplicate/i.test(vecRes.stderr + vecRes.stdout)) {
      deps.log(`Vectorize check note: ${(vecRes.stderr || vecRes.stdout).trim()}`);
    }
  }

  // 4. Apply D1 migrations automatically.
  const migRes = deps.runWrangler(['d1', 'migrations', 'apply', 'DB', '--remote', ...cfgArgs]);
  if (!migRes.ok) {
    throw new Error(`D1 migration failed: ${migRes.stderr || migRes.stdout}`);
  }

  // 5. Deploy Worker.
  const deployRes = deps.runWrangler(['deploy', ...cfgArgs]);
  if (!deployRes.ok) {
    throw new Error(`Worker deploy failed: ${deployRes.stderr || deployRes.stdout}`);
  }

  // 6. Health check and automatic rollback on failure.
  const targetUrl = opts.healthUrl || parseDeployedUrl(deployRes.stdout);
  let healthOk = true;
  let rolledBack = false;
  if (targetUrl) {
    healthOk = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await deps.fetchHealth(`${targetUrl.replace(/\/$/, '')}/health`);
        if (res.ok) {
          healthOk = true;
          break;
        }
      } catch {
        // Retry transient propagation delay.
      }
    }
    if (!healthOk) {
      deps.log(`Health check failed for ${targetUrl}/health.`);
      if (previousVersion) {
        deps.log(`Rolling back to previous version ${previousVersion}...`);
        const rb = deps.runWrangler(['rollback', previousVersion, '--yes', ...cfgArgs]);
        rolledBack = rb.ok;
      }
      throw new Error(
        rolledBack
          ? `Health check failed; automatically rolled back to ${previousVersion}.`
          : 'Health check failed after deployment.'
      );
    }
  }

  return { previousVersion, backedUp, healthOk, rolledBack, deployedUrl: targetUrl };
}

async function main() {
  const configPath = process.env.WRANGLER_CONFIG || 'wrangler.jsonc';
  const raw = parse(await readFile(configPath, 'utf8'));
  const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
  const deps = {
    runWrangler: args => {
      const r = spawnSync(process.execPath, [cli, ...args], {
        encoding: 'utf8',
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      });
      return { ok: r.status === 0, stdout: r.stdout || '', stderr: r.stderr || '' };
    },
    fetchHealth: async url => {
      const res = await fetch(url);
      return { ok: res.ok, status: res.status };
    },
    log: msg => console.log(`[cf-deploy] ${msg}`),
  };

  const publicUrl = raw.vars?.PUBLIC_URL && !raw.vars.PUBLIC_URL.includes('configure-before-deploy.example')
    ? raw.vars.PUBLIC_URL
    : undefined;

  const result = await runSafeDeploy(deps, {
    configPath,
    workerName: raw.name || 'obsidian-semantic-engine',
    r2Bucket: raw.r2_buckets?.[0]?.bucket_name || '',
    vectorizeIndex: raw.vectorize?.[0]?.index_name || '',
    healthUrl: publicUrl,
  });
  console.log('[cf-deploy] Complete:', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.error('[cf-deploy] Error:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
