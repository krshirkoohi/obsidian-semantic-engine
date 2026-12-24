import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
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

function formatD1FreeTierMessage(output) {
  if (/\b7500\b|daily.*write.*limit|exceeded.*write.*quota|D1_ERROR.*limit/i.test(output)) {
    return (
      'Cloudflare D1 Free Tier daily write limit reached (code 7500). ' +
      'Wait until 00:00 UTC for the free daily limit to reset, or upgrade to Cloudflare Workers Paid ($5/month) in your Cloudflare dashboard, then re-run deploy.'
    );
  }
  return null;
}

export function deriveResourceNames(projectName, rawConfig) {
  const clean = (projectName || rawConfig?.name || 'obsidian-semantic-engine')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '') || 'obsidian-semantic-engine';
  const curR2 = rawConfig?.r2_buckets?.[0]?.bucket_name || '';
  const curD1 = rawConfig?.d1_databases?.[0]?.database_name || '';
  const curVec = rawConfig?.vectorize?.[0]?.index_name || '';
  return {
    workerName: clean,
    r2Bucket: !curR2 || curR2 === 'obsidian-semantic-engine-vault' ? `${clean}-vault` : curR2,
    d1Database: !curD1 || curD1 === 'obsidian-semantic-engine' ? clean : curD1,
    vectorizeIndex: !curVec || curVec === 'obsidian-semantic-engine' ? clean : curVec,
  };
}

/**
 * Automated, zero-terminal Cloudflare deployment and update pipeline:
 * 1. Records current deployed version ID (for automatic rollback on updates).
 * 2. Backs up vault/manifest.json inside R2 before changing anything.
 * 3. Ensures the 384-dim cosine Vectorize index exists (idempotent).
 * 4. Runs D1 schema migrations automatically (with plain-English code 7500 guidance).
 * 5. Deploys the Worker.
 * 6. Waits for Cloudflare edge propagation and verifies /health; rolls back only if truly unreachable after timeout.
 */
export async function runSafeDeploy(deps, opts) {
  const cfgArgs = ['--config', opts.configPath];
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const maxHealthAttempts = opts.maxHealthAttempts ?? 12;
  const retryDelayMs = opts.retryDelayMs ?? 4000;

  // 1. Capture previous deployment version ID if this is an update.
  const listRes = deps.runWrangler(['deployments', 'list', ...cfgArgs]);
  const previousVersion = listRes.ok ? parseLatestVersionId(listRes.stdout) : null;
  if (previousVersion) deps.log(`Recorded previous version for rollback: ${previousVersion}`);
  else deps.log('First deployment detected (no prior version to roll back).');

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
    deps.log(`Ensuring Vectorize index "${opts.vectorizeIndex}" (384 dimensions, cosine)...`);
    const vecRes = deps.runWrangler(['vectorize', 'create', opts.vectorizeIndex, '--dimensions=384', '--metric=cosine']);
    if (!vecRes.ok && !/already exists|duplicate/i.test(vecRes.stderr + vecRes.stdout)) {
      deps.log(`Vectorize check note: ${(vecRes.stderr || vecRes.stdout).trim()}`);
    }
  }

  // 4. Apply D1 migrations automatically.
  deps.log('Applying D1 database migrations...');
  const migRes = deps.runWrangler(['d1', 'migrations', 'apply', 'DB', '--remote', ...cfgArgs]);
  if (!migRes.ok) {
    const combined = `${migRes.stderr}\n${migRes.stdout}`;
    const quotaMsg = formatD1FreeTierMessage(combined);
    if (quotaMsg) throw new Error(quotaMsg);
    throw new Error(`D1 migration failed: ${combined.trim()}`);
  }

  // 5. Deploy Worker.
  deps.log(`Deploying Worker "${opts.workerName}"...`);
  const deployRes = deps.runWrangler(['deploy', ...cfgArgs]);
  if (!deployRes.ok) {
    const combined = `${deployRes.stderr}\n${deployRes.stdout}`;
    const quotaMsg = formatD1FreeTierMessage(combined);
    if (quotaMsg) throw new Error(quotaMsg);
    throw new Error(`Worker deploy failed: ${combined.trim()}`);
  }

  // 6. Wait for Cloudflare edge propagation and verify /health.
  const targetUrl = opts.healthUrl || parseDeployedUrl(deployRes.stdout);
  let healthOk = true;
  let healthAttempts = 0;
  let rolledBack = false;
  if (targetUrl) {
    const healthEndpoint = `${targetUrl.replace(/\/$/, '')}/health`;
    healthOk = false;
    let lastStatus = 'no response';
    for (let attempt = 1; attempt <= maxHealthAttempts; attempt++) {
      healthAttempts = attempt;
      try {
        const res = await deps.fetchHealth(healthEndpoint);
        lastStatus = `HTTP ${res.status}`;
        if (res.ok) {
          healthOk = true;
          deps.log(`Health check passed on attempt ${attempt}/${maxHealthAttempts} (${healthEndpoint} -> HTTP ${res.status}).`);
          break;
        }
      } catch (err) {
        lastStatus = err instanceof Error ? err.message : 'network error';
      }
      if (attempt < maxHealthAttempts) {
        deps.log(`Waiting for edge propagation: attempt ${attempt}/${maxHealthAttempts} got ${lastStatus}, retrying in ${Math.round(retryDelayMs / 1000)}s...`);
        if (retryDelayMs > 0) await sleep(retryDelayMs);
      }
    }
    if (!healthOk) {
      deps.log(`Health check failed after ${maxHealthAttempts} attempts (${lastStatus}) for ${healthEndpoint}.`);
      if (previousVersion) {
        deps.log(`Rolling back to previous version ${previousVersion}...`);
        const rb = deps.runWrangler(['rollback', previousVersion, '--yes', ...cfgArgs]);
        rolledBack = rb.ok;
      }
      throw new Error(
        rolledBack
          ? `Health check failed after ${maxHealthAttempts} attempts (${lastStatus}); automatically rolled back to ${previousVersion}.`
          : `Health check failed after ${maxHealthAttempts} attempts (${lastStatus}) for ${healthEndpoint}.`
      );
    }
  }

  return { previousVersion, backedUp, healthOk, healthAttempts, rolledBack, deployedUrl: targetUrl };
}

export async function runCfDeployCli() {
  const configPath = process.env.WRANGLER_CONFIG || 'wrangler.jsonc';
  const raw = parse(await readFile(configPath, 'utf8'));
  const derived = deriveResourceNames(process.env.WORKERS_CI_PROJECT_NAME || raw.name, raw);

  // If Cloudflare Workers Builds renamed the project, align template resource names automatically.
  let activeConfigPath = configPath;
  if (
    derived.workerName !== raw.name ||
    (raw.r2_buckets?.[0] && raw.r2_buckets[0].bucket_name !== derived.r2Bucket) ||
    (raw.d1_databases?.[0] && raw.d1_databases[0].database_name !== derived.d1Database) ||
    (raw.vectorize?.[0] && raw.vectorize[0].index_name !== derived.vectorizeIndex)
  ) {
    const adjusted = structuredClone(raw);
    adjusted.name = derived.workerName;
    if (adjusted.r2_buckets?.[0]) adjusted.r2_buckets[0].bucket_name = derived.r2Bucket;
    if (adjusted.d1_databases?.[0]) adjusted.d1_databases[0].database_name = derived.d1Database;
    if (adjusted.vectorize?.[0]) adjusted.vectorize[0].index_name = derived.vectorizeIndex;
    activeConfigPath = '/tmp/wrangler.cf-deploy.json';
    await writeFile(activeConfigPath, JSON.stringify(adjusted, null, 2) + '\n');
  }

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
    configPath: activeConfigPath,
    workerName: derived.workerName,
    r2Bucket: derived.r2Bucket,
    vectorizeIndex: derived.vectorizeIndex,
    healthUrl: publicUrl,
  });
  console.log('[cf-deploy] Complete:', JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCfDeployCli().catch(err => {
    console.error('[cf-deploy] Error:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
