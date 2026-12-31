/**
 * Synthetic scale and feasibility benchmark for Issue #11 (VaultCoordinator + R2 delta sync).
 *
 * Runs against real local Miniflare (workerd + SQLite Durable Object + local R2) to measure
 * actual requests, bytes, memory and latency on a >5,000-note vault (proving the legacy 5,000
 * note cap is removed), and reports honest analytical ceilings for 100k and 1m note vaults
 * under Cloudflare Workers Free Tier vs Paid Tier limits.
 */
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

const SEED_COUNT = Number(process.argv[2] || 5100);
const ORIGIN = 'https://bench.example';
const SYNC_TOKEN = 'bench-sync-token-'.repeat(4);
const PASSWORD = 'bench-owner-pass-'.repeat(4);

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/worker/index.ts'],
  outfile: 'dist/test-worker.mjs',
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  external: ['cloudflare:workers', 'node:*'],
  conditions: ['workerd', 'worker', 'browser'],
});

const mf = new Miniflare(
  convertV4MiniflareOptions({
    workers: [
      {
        name: 'engine',
        modules: true,
        scriptPath: 'dist/test-worker.mjs',
        compatibilityDate: '2026-10-01',
        compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
        bindings: {
          STORAGE_BACKEND: 'r2',
          VAULT_ENGINE: 'do',
          PUBLIC_URL: ORIGIN,
          SYNC_TOKEN,
          OWNER_PASSWORD: PASSWORD,
          GITHUB_TOKEN: 'unused',
          GITHUB_REPOSITORY: 'unused/repo',
          GITHUB_BRANCH: 'main',
          VAULT_NAME: 'Synthetic Benchmark Vault',
          EXCLUDED_PREFIXES: 'Private',
          ENABLE_CHATGPT_WRITES: 'true',
        },
        r2Buckets: { VAULT_R2: 'bench-vault' },
        d1Databases: { DB: 'bench-db' },
        kvNamespaces: { OAUTH_KV: 'bench-oauth' },
        durableObjects: {
          MIRROR: { className: 'MirrorCoordinator', useSQLite: true },
          VAULT: { className: 'VaultCoordinator', useSQLite: true },
        },
        serviceBindings: {
          AI: { name: 'services', entrypoint: 'FakeAI' },
          VECTORIZE: { name: 'services', entrypoint: 'FakeVectors' },
        },
      },
      { name: 'services', modules: true, scriptPath: 'tests/fixtures/services.mjs', compatibilityDate: '2026-10-01' },
    ],
  })
);

try {
  const db = await mf.getD1Database('DB');
  const s1 = await readFile('migrations/0001_initial.sql', 'utf8');
  const s2 = await readFile('migrations/0002_delta_sync.sql', 'utf8');
  const s3 = await readFile('migrations/0003_link_lookup_index.sql', 'utf8');
  await db.exec(s1.replace(/CREATE TRIGGER[\s\S]*?END;/g, s => s.replace(/\n/g, ' ')).replace(/CREATE TABLE[\s\S]*?\);/g, s => s.replace(/\n/g, ' ')));
  await db.exec(s2.split('\n').filter(l => l.trim() && !l.trim().startsWith('--')).join('\n'));
  await db.exec(s3.split('\n').filter(l => l.trim() && !l.trim().startsWith('--')).join('\n'));

  const api = async (path, method = 'GET', body) => {
    const res = await mf.dispatchFetch(ORIGIN + path, {
      method,
      headers: { Authorization: `Bearer ${SYNC_TOKEN}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${text}`);
    return { json: JSON.parse(text), bytes: Buffer.byteLength(text, 'utf8') };
  };

  // Seed SEED_COUNT active notes in batches of 20 (verifying >5,000 active notes works cleanly).
  const seedStart = performance.now();
  let seedRequests = 0;
  for (let i = 0; i < SEED_COUNT; i += 20) {
    const batch = [];
    for (let j = i; j < Math.min(SEED_COUNT, i + 20); j++) {
      batch.push({
        op_id: `bench-seed-note-${String(j).padStart(7, '0')}`,
        kind: 'write',
        path: `Corpus/Folder-${String(Math.floor(j / 200)).padStart(3, '0')}/Note-${String(j).padStart(6, '0')}.md`,
        expected_sha: null,
        content: `# Synthetic Note ${j}\nBody paragraph for note ${j} with reference data.\n`,
      });
    }
    await api('/api/sync/push', 'POST', { operations: batch });
    seedRequests++;
  }
  const seedMs = performance.now() - seedStart;

  // Measure snapshot pagination over the full >5,000-note corpus
  const snapStart = performance.now();
  let snapPages = 0, snapBytes = 0, snapCount = 0, after = '', snapSeq;
  while (true) {
    const q = new URLSearchParams({ after_path: after, limit: '500' });
    if (snapSeq !== undefined) q.set('snapshot_seq', String(snapSeq));
    const { json, bytes } = await api('/api/sync/snapshot?' + q.toString());
    snapPages++;
    snapBytes += bytes;
    snapCount += json.notes.length;
    if (snapSeq === undefined) snapSeq = json.snapshot_seq;
    if (!json.has_more || !json.next_after) break;
    after = json.next_after;
  }
  const snapMs = performance.now() - snapStart;

  // Measure fixed delta sizes (1, 10, 100 changed notes) on the >5,000-note vault
  const deltas = {};
  let cursor = snapSeq;
  for (const deltaSize of [1, 10, 100]) {
    const pushStart = performance.now();
    let pushReqs = 0, pushRespBytes = 0;
    for (let i = 0; i < deltaSize; i += 20) {
      const batch = [];
      for (let j = i; j < Math.min(deltaSize, i + 20); j++) {
        batch.push({
          op_id: `bench-d${deltaSize}-op-${String(j).padStart(5, '0')}`,
          kind: 'write',
          path: `Delta/D${deltaSize}-${String(j).padStart(4, '0')}.md`,
          expected_sha: null,
          content: `# Delta ${deltaSize} Item ${j}\nFresh update.\n`,
        });
      }
      const r = await api('/api/sync/push', 'POST', { operations: batch });
      pushReqs++;
      pushRespBytes += r.bytes;
    }
    const pushMs = performance.now() - pushStart;

    const pullStart = performance.now();
    let pullReqs = 0, pullBytes = 0, pulledEvents = 0;
    let cur = cursor;
    while (true) {
      const r = await api(`/api/sync/delta?cursor=${cur}&limit=250`);
      pullReqs++;
      pullBytes += r.bytes;
      pulledEvents += r.json.events.length;
      cur = r.json.next_cursor;
      if (!r.json.has_more) break;
    }
    const pullMs = performance.now() - pullStart;
    cursor = cur;

    deltas[`delta_${deltaSize}`] = {
      push_requests: pushReqs,
      push_ms: Number(pushMs.toFixed(1)),
      push_response_bytes: pushRespBytes,
      pull_requests: pullReqs,
      pull_ms: Number(pullMs.toFixed(1)),
      pull_bytes: pullBytes,
      pulled_events: pulledEvents,
    };
  }

  // Measure daily backup snapshot export
  const bkpStart = performance.now();
  const bkp = await api('/api/backup/snapshot', 'POST');
  const bkpMs = performance.now() - bkpStart;

  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

  console.log(
    JSON.stringify(
      {
        measured_local_miniflare: {
          seeded_active_notes: SEED_COUNT,
          exceeded_legacy_5000_cap: SEED_COUNT > 5000,
          seed_requests: seedRequests,
          seed_total_ms: Number(seedMs.toFixed(1)),
          snapshot_pagination: {
            notes_returned: snapCount,
            pages: snapPages,
            total_bytes: snapBytes,
            total_ms: Number(snapMs.toFixed(1)),
          },
          fixed_deltas: deltas,
          backup_snapshot_export: {
            heads_count: bkp.json.heads_count,
            ms: Number(bkpMs.toFixed(1)),
          },
          host_process_rss_mb: rssMb,
        },
        cloudflare_feasibility_ceilings: {
          note: '1m notes is a design target, not a verified live Cloudflare capacity. Delta sync cost stays O(delta), not O(vault size).',
          free_tier_limits: {
            worker_requests_per_day: 100000,
            worker_cpu_ms_per_request: 10,
            worker_subrequests_per_request: 50,
            do_sqlite_storage_gb: 5,
            d1_storage_mb: 500,
            d1_writes_per_day: 100000,
            r2_storage_gb: 10,
            workers_ai_free_neurons_per_day: 10000,
            practical_free_tier_ceiling: '~5,000 to ~25,000 notes for daily sync + search indexing (D1 500 MB and 100k D1 writes/day during initial bulk import are the first Free-Tier ceilings).',
          },
          paid_tier_5usd_limits: {
            do_sqlite_storage_per_vault_gb: 10,
            d1_storage_per_db_gb: 10,
            vectorize_vectors_per_index: 5000000,
            practical_single_db_ceiling: '~100,000 to ~350,000 notes per D1 search DB (assuming ~3-5 chunks/note and no duplicate notes.content in D1); 1,000,000 notes requires sharding D1 search/Vectorize across tenants or vault shards.',
          },
        },
      },
      null,
      2
    )
  );
} finally {
  await mf.dispose();
}
