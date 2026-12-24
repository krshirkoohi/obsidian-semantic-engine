import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'esbuild';
import { mkdir, readFile } from 'node:fs/promises';

const ORIGIN = 'https://bench.example';
const SYNC_TOKEN = 'bench-sync-token-'.repeat(4);
const PASSWORD = 'bench-owner-pass-'.repeat(4);

// Synthetic historical vault covering 2024-2026 across recipes, technical notes,
// home maintenance, travel, and dated daily journals.
const CORPUS = [
  { path: 'Days/2025-10-04.md', content: '---\ntags: [food, cooking]\ndate: 2025-10-04\n---\n# Autumn Supper\nCooked lemon chicken and roasted garlic potatoes for dinner with friends.' },
  { path: 'Days/2025-10-12.md', content: '---\ntags: [home]\ndate: 2025-10-12\n---\n# Boiler Service\nReplaced the faulty diverter valve on the central heating boiler. Pressure back to 1.5 bar.' },
  { path: 'Days/2025-10-20.md', content: '---\ntags: [travel]\ndate: 2025-10-20\n---\n# Lisbon Planning\nBooked return flights to Lisbon and reserved a flat in Alfama.' },
  { path: 'Days/2025-11-02.md', content: '---\ntags: [food]\ndate: 2025-11-02\n---\n# Winter Stew\nSlow-cooked beef and rosemary meal for Sunday evening.' },
  { path: 'Days/2026-03-14.md', content: '---\ntags: [work, engineering]\ndate: 2026-03-14\n---\n# OAuth Debugging\nFixed RFC-7636 PKCE verifier mismatch causing 400 invalid_grant on token exchange.' },
  { path: 'Days/2026-03-22.md', content: '---\ntags: [work, engineering]\ndate: 2026-03-22\n---\n# Proxy Incident\nBus Wi-Fi captive portal returned HTML 200 OK instead of JSON, throwing ERR_CAPTIVE_PORTAL.' },
  { path: 'Days/2026-06-01.md', content: '---\ntags: [health]\ndate: 2026-06-01\n---\n# Dental Checkup\nAnnual dentist appointment cleared with no fillings needed.' },
  { path: 'Days/2026-09-18.md', content: '---\ntags: [work]\ndate: 2026-09-18\n---\n# Vectorize Limits\nEmbedding model bge-small-en-v1.5 uses 384 dimensions with cosine similarity.' },
  { path: 'Projects/Heating.md', content: '---\ntags: [home, maintenance]\n---\n# Heating Notes\nBleed upstairs radiators every October and check boiler pressure gauge.' },
  { path: 'Projects/Recipes.md', content: '---\ntags: [food]\n---\n# Quick Weeknight Dinners\nTahini noodles, roast salmon and lemon chicken are reliable supper ideas.' },
  { path: 'Archive/2024-07-10.md', content: '---\ntags: [travel]\ndate: 2024-07-10\n---\n# Cornwall Trip\nDrove down to St Ives and walked the coastal path.' },
  { path: 'Archive/2024-11-15.md', content: '---\ntags: [education]\ndate: 2024-11-15\n---\n# Physics Thesis\nSubmitted final MSc quantum optics draft and backed up figures.' },
];

const QUERIES = [
  // Conceptual queries
  { name: 'conceptual_meal', category: 'conceptual', input: { query: 'evening meal ideas', limit: 5 }, relevant: ['Days/2025-10-04.md', 'Days/2025-11-02.md', 'Projects/Recipes.md'] },
  { name: 'conceptual_eating', category: 'conceptual', input: { query: 'eating dinner supper', limit: 5 }, relevant: ['Days/2025-10-04.md', 'Projects/Recipes.md'] },
  // Exact terminology queries
  { name: 'exact_pkce', category: 'exact', input: { query: 'RFC-7636 PKCE invalid_grant', limit: 5 }, relevant: ['Days/2026-03-14.md'] },
  { name: 'exact_error_code', category: 'exact', input: { query: 'ERR_CAPTIVE_PORTAL', limit: 5 }, relevant: ['Days/2026-03-22.md'] },
  { name: 'exact_model_id', category: 'exact', input: { query: 'bge-small-en-v1.5 384', limit: 5 }, relevant: ['Days/2026-09-18.md'] },
  // Historical event retrieval
  { name: 'history_boiler', category: 'historical', input: { query: 'diverter valve central heating boiler', limit: 5 }, relevant: ['Days/2025-10-12.md', 'Projects/Heating.md'] },
  { name: 'history_lisbon', category: 'historical', input: { query: 'Lisbon Alfama flights', limit: 5 }, relevant: ['Days/2025-10-20.md'] },
  { name: 'history_cornwall', category: 'historical', input: { query: 'St Ives coastal path', limit: 5 }, relevant: ['Archive/2024-07-10.md'] },
  // Date-filtered searches
  { name: 'date_oct_2025_food', category: 'date_filtered', input: { query: 'evening meal', date_from: '2025-10-01', date_to: '2025-10-31', limit: 5 }, relevant: ['Days/2025-10-04.md'] },
  { name: 'date_oct_2025_home', category: 'date_filtered', input: { query: 'boiler pressure', date_from: '2025-10-01', date_to: '2025-10-31', limit: 5 }, relevant: ['Days/2025-10-12.md'] },
  { name: 'date_mar_2026_eng', category: 'date_filtered', input: { query: 'OAuth token PKCE', date_from: '2026-03-01', date_to: '2026-03-31', limit: 5 }, relevant: ['Days/2026-03-14.md'] },
  { name: 'date_2024_thesis', category: 'date_filtered', input: { query: 'MSc quantum optics', date_from: '2024-01-01', date_to: '2024-12-31', limit: 5 }, relevant: ['Archive/2024-11-15.md'] },
];

function precisionAtK(retrieved, relevant, k) {
  const top = retrieved.slice(0, k);
  if (!top.length) return 0;
  const relSet = new Set(relevant);
  return top.filter(id => relSet.has(id)).length / k;
}

function recallAtK(retrieved, relevant, k) {
  if (!relevant.length) return 1;
  const top = retrieved.slice(0, k);
  const relSet = new Set(relevant);
  return top.filter(id => relSet.has(id)).length / relevant.length;
}

function reciprocalRank(retrieved, relevant) {
  const relSet = new Set(relevant);
  const idx = retrieved.findIndex(id => relSet.has(id));
  return idx === -1 ? 0 : 1 / (idx + 1);
}

function jaccard(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  const union = new Set([...setA, ...setB]);
  if (!union.size) return 1;
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  return inter / union.size;
}

async function main() {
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
            PUBLIC_URL: ORIGIN,
            SYNC_TOKEN,
            OWNER_PASSWORD: PASSWORD,
            VAULT_NAME: 'Benchmark Vault',
            EXCLUDED_PREFIXES: 'Private',
            ENABLE_CHATGPT_WRITES: 'false',
          },
          r2Buckets: { VAULT_R2: 'bench-vault' },
          d1Databases: { DB: 'bench-db' },
          kvNamespaces: { OAUTH_KV: 'bench-oauth' },
          durableObjects: { MIRROR: { className: 'MirrorCoordinator', useSQLite: true } },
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
    const schema = await readFile('migrations/0001_initial.sql', 'utf8');
    await db.exec(
      schema
        .replace(/CREATE TRIGGER[\s\S]*?END;/g, s => s.replace(/\n/g, ' '))
        .replace(/CREATE TABLE[\s\S]*?\);/g, s => s.replace(/\n/g, ' '))
    );
    const bindings = await mf.getBindings();
    const api = (path, method = 'GET', body) =>
      mf.dispatchFetch(ORIGIN + path, {
        method,
        headers: { Authorization: `Bearer ${SYNC_TOKEN}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    for (const doc of CORPUS) {
      const r = await api('/api/note', 'PUT', { path: doc.path, content: doc.content, expected_sha: null });
      if (!r.ok) throw new Error(`Seed failed for ${doc.path}: ${r.status}`);
    }
    const mirrorId = bindings.MIRROR.idFromName('vault');
    for (let pass = 0; pass < 4; pass++) {
      const r = await (await bindings.MIRROR.get(mirrorId).fetch('https://mirror.internal/sync')).json();
      if (r.complete) break;
    }

    const modes = ['hybrid', 'semantic', 'keyword'];
    const perMode = Object.fromEntries(modes.map(m => [m, { p3: [], r3: [], p5: [], r5: [], mrr: [], latency: [], hits: {} }]));

    for (const q of QUERIES) {
      for (const mode of modes) {
        const res = await (await api('/api/search', 'POST', { ...q.input, mode })).json();
        const ids = res.results.map(r => r.id);
        perMode[mode].p3.push(precisionAtK(ids, q.relevant, 3));
        perMode[mode].r3.push(recallAtK(ids, q.relevant, 3));
        perMode[mode].p5.push(precisionAtK(ids, q.relevant, 5));
        perMode[mode].r5.push(recallAtK(ids, q.relevant, 5));
        perMode[mode].mrr.push(reciprocalRank(ids, q.relevant));
        perMode[mode].latency.push(res.diagnostics.total_time_ms);
        perMode[mode].hits[q.name] = ids;
      }
    }

    const avg = arr => Number((arr.reduce((a, b) => a + b, 0) / (arr.length || 1)).toFixed(3));
    const p95 = arr => {
      const s = [...arr].sort((a, b) => a - b);
      return Number((s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] || 0).toFixed(2));
    };

    const summary = {};
    for (const mode of modes) {
      summary[mode] = {
        precision_at_3: avg(perMode[mode].p3),
        recall_at_3: avg(perMode[mode].r3),
        precision_at_5: avg(perMode[mode].p5),
        recall_at_5: avg(perMode[mode].r5),
        mrr: avg(perMode[mode].mrr),
        mean_latency_ms: avg(perMode[mode].latency),
        p95_latency_ms: p95(perMode[mode].latency),
      };
    }

    const overlap = {
      hybrid_vs_semantic: avg(QUERIES.map(q => jaccard(perMode.hybrid.hits[q.name], perMode.semantic.hits[q.name]))),
      hybrid_vs_keyword: avg(QUERIES.map(q => jaccard(perMode.hybrid.hits[q.name], perMode.keyword.hits[q.name]))),
      semantic_vs_keyword: avg(QUERIES.map(q => jaccard(perMode.semantic.hits[q.name], perMode.keyword.hits[q.name]))),
    };

    console.log(JSON.stringify({ corpus_notes: CORPUS.length, queries: QUERIES.length, summary, overlap }, null, 2));
  } finally {
    await mf.dispose();
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
