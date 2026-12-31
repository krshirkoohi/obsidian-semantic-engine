import { renderSVG } from 'uqr';
import { z } from 'zod';
import { APP_VERSION, digest, endpoint, HttpError, MAX_NOTE_BYTES } from '../shared';
import {
  DEFAULT_UPDATE_CHANNEL,
  EMBEDDED_CHANGELOG,
  fetchLatestRelease,
  formatD1QuotaError,
  FREE_TIER_GUARDRAILS,
  htmlToMarkdown,
  isNewerVersion,
  isPlaceholderSecret,
  sanitiseImportFilename,
  UPSTREAM_REPO,
  validateImportFile,
  VECTORIZE_FREE_MAX_CHUNKS,
} from '../shared-updates';
import { assertNotRateLimited, constantTimeEqual, escapeHtml, listOAuthGrants, rateLimit, revokeAllOAuthGrants, revokeOAuthGrant, secretMatches } from './auth';
import { requestSync } from './mcp';
import { mirrorStatus } from './mirror';
import { R2Vault } from './r2';
import { DurableVaultClient } from './vault-client';
import { searchNotes } from './search';
import type { Env } from './types';
import { openVault } from './vault';

const SEALED_CONFIG_KEY = 'setup:sealed-config';
const SESSION_PREFIX = 'setup:session:';
const SUPPORT_KEY = 'setup:support-mode';

interface SealedConfig {
  publicUrl: string;
  ownerPassword: string;
  syncToken: string;
  vaultName: string;
  enableWrites: boolean;
  updateChannel: 'stable';
  sealedAt: string;
}

interface SupportGrant {
  tokenHash: string;
  enabledAt: string;
  expiresAt: string;
}

export interface RuntimeConfigResult {
  env: Env;
  configured: boolean;
  source: 'env' | 'kv' | 'unconfigured';
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
}

/** Name of the MirrorCoordinator instance that arbitrates first-run sealing. */
export const SETUP_SEAL_COORDINATOR = 'setup-seal';

function claimConfigured(env: Env): boolean {
  return !isPlaceholderSecret(env.SETUP_CLAIM_TOKEN);
}

async function claimHash(env: Env): Promise<string> {
  return digest(`ose-setup-claim:${String(env.SETUP_CLAIM_TOKEN || '').trim()}`);
}

function sealCoordinator(env: Env): DurableObjectStub {
  return env.MIRROR.get(env.MIRROR.idFromName(SETUP_SEAL_COORDINATOR));
}

/**
 * Records the seal in a Durable Object, which runs one request at a time, so exactly
 * one of several concurrent first-run seals wins. Returns false if this deployment
 * (for the current claim code) is already sealed.
 */
async function claimSealAtomically(env: Env, sealed: SealedConfig): Promise<boolean> {
  const res = await sealCoordinator(env).fetch('https://mirror.internal/setup-seal/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claim_hash: await claimHash(env), config: sealed }),
  });
  if (res.status === 409) return false;
  if (!res.ok) throw new HttpError(503, 'Could not record the seal. Try again in a moment.');
  return true;
}

async function recordedSeal(env: Env): Promise<SealedConfig | null> {
  if (!claimConfigured(env)) return null;
  try {
    const res = await sealCoordinator(env).fetch(`https://mirror.internal/setup-seal/state?claim_hash=${await claimHash(env)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { config?: SealedConfig | null };
    return data.config ?? null;
  } catch {
    return null;
  }
}

async function updateRecordedSeal(env: Env, sealed: SealedConfig) {
  try {
    await sealCoordinator(env).fetch('https://mirror.internal/setup-seal/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: sealed }),
    });
  } catch {
    // KV holds the live config; the coordinator copy is only a recovery record.
  }
}

function isPlaceholderUrl(url: string | undefined): boolean {
  return !url || url.includes('configure-before-deploy.example');
}

/**
 * Resolves runtime credentials: explicit Wrangler secrets always take precedence.
 * For one-click "Deploy to Cloudflare" deployments without CLI secrets, falls back
 * to one-time sealed configuration stored privately in the owner's OAUTH_KV.
 */
export async function resolveRuntimeEnv(env: Env): Promise<RuntimeConfigResult> {
  const envPublicOk = !isPlaceholderUrl(env.PUBLIC_URL);
  const envOwnerOk = !isPlaceholderSecret(env.OWNER_PASSWORD);
  const envSyncOk = !isPlaceholderSecret(env.SYNC_TOKEN);

  if (envPublicOk && envOwnerOk && envSyncOk) {
    return { env, configured: true, source: 'env' };
  }
  try {
    const raw = await env.OAUTH_KV.get(SEALED_CONFIG_KEY);
    if (raw) {
      const sealed = JSON.parse(raw) as SealedConfig;
      if (
        sealed.publicUrl &&
        !isPlaceholderUrl(sealed.publicUrl) &&
        !isPlaceholderSecret(sealed.ownerPassword) &&
        !isPlaceholderSecret(sealed.syncToken)
      ) {
        const merged: Env = {
          ...env,
          PUBLIC_URL: envPublicOk ? env.PUBLIC_URL : sealed.publicUrl,
          OWNER_PASSWORD: envOwnerOk ? env.OWNER_PASSWORD : sealed.ownerPassword,
          SYNC_TOKEN: envSyncOk ? env.SYNC_TOKEN : sealed.syncToken,
          VAULT_NAME: sealed.vaultName || env.VAULT_NAME || 'My Vault',
          ENABLE_CHATGPT_WRITES: env.ENABLE_CHATGPT_WRITES ?? (sealed.enableWrites ? 'true' : 'false'),
          UPDATE_CHANNEL: sealed.updateChannel || env.UPDATE_CHANNEL || DEFAULT_UPDATE_CHANNEL,
        };
        return { env: merged, configured: true, source: 'kv' };
      }
    }
  } catch {
    // Fail closed if KV is unreadable.
  }
  return { env, configured: false, source: 'unconfigured' };
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

async function verifySession(request: Request, env: Env): Promise<boolean> {
  const token = getCookie(request, 'ose_setup_session');
  if (!token || token.length < 32) return false;
  const key = SESSION_PREFIX + (await digest(token));
  const value = await env.OAUTH_KV.get(key);
  return value === '1';
}

function assertSameOriginPost(request: Request, origin: string) {
  const reqOrigin = request.headers.get('Origin');
  if (reqOrigin !== origin) throw new HttpError(403, 'Invalid request origin.');
}

export async function buildSafeDiagnostics(env: Env): Promise<Record<string, unknown>> {
  const status = await mirrorStatus(env) as {
    sync?: {
      source_notes?: number;
      indexed_notes?: number;
      remaining?: number;
      deferred_count?: number;
      dead_letter_count?: number;
      quota_deferred?: boolean;
      next_retry_at?: string | null;
      complete?: boolean;
      last_attempt?: string;
    };
    last_complete?: { at?: string };
    last_error?: { at?: string };
    errors?: { error?: string }[];
  };
  let r2NoteCount: number | null = null;
  let attachmentCount = 0;
  let attachmentBytes = 0;
  let activeChunkCount = 0;
  try {
    const chunkRow = await env.DB.prepare('SELECT COUNT(*) AS n FROM chunks c JOIN notes n ON c.path = n.path WHERE n.active = 1').first<{ n: number }>();
    activeChunkCount = chunkRow?.n ?? 0;
  } catch {
    activeChunkCount = 0;
  }
  try {
    const vault = openVault(env);
    const listed = await vault.list();
    r2NoteCount = listed.notes.length;
    if ('listAttachments' in vault && typeof vault.listAttachments === 'function') {
      const att = await vault.listAttachments();
      attachmentCount = att.attachments.length;
      attachmentBytes = att.total_bytes;
    }
  } catch {
    r2NoteCount = null;
  }
  // Strictly scrub note titles, paths, content and credentials.
  const errorCategories = [...new Set((status.errors || []).map(e => (e.error || 'unknown').slice(0, 80)))].slice(0, 10);
  const vectorizeUsagePct = Number(((activeChunkCount / VECTORIZE_FREE_MAX_CHUNKS) * 100).toFixed(1));
  return {
    generated_at: new Date().toISOString(),
    version: APP_VERSION,
    backend: env.STORAGE_BACKEND || 'r2',
    update_channel: env.UPDATE_CHANNEL || DEFAULT_UPDATE_CHANNEL,
    writes_enabled: env.ENABLE_CHATGPT_WRITES === 'true',
    note_count: r2NoteCount,
    attachment_count: attachmentCount,
    attachment_storage_mb: Number((attachmentBytes / (1024 * 1024)).toFixed(2)),
    free_tier_r2_limit_gb: 10,
    active_chunk_count: activeChunkCount,
    vectorize_free_chunk_limit: VECTORIZE_FREE_MAX_CHUNKS,
    vectorize_usage_pct: vectorizeUsagePct,
    indexed_notes: status.sync?.indexed_notes ?? 0,
    remaining_to_index: status.sync?.remaining ?? 0,
    deferred_to_index: status.sync?.deferred_count ?? 0,
    dead_letter_count: status.sync?.dead_letter_count ?? 0,
    quota_deferred: Boolean(status.sync?.quota_deferred),
    next_retry_at: status.sync?.next_retry_at ?? null,
    index_complete: status.sync?.complete ?? false,
    last_complete_at: status.last_complete?.at ?? null,
    has_last_error: !!status.last_error,
    index_error_count: status.errors?.length ?? 0,
    error_categories: errorCategories,
    vault_engine: env.STORAGE_BACKEND === 'r2' && env.VAULT_ENGINE === 'do' && env.VAULT ? 'durable-object' : env.STORAGE_BACKEND || 'github',
    fixed_note_limit: env.STORAGE_BACKEND === 'r2' && env.VAULT_ENGINE === 'do' && env.VAULT ? null : 5000,
    privacy_notice: 'Diagnostic summary only. Contains zero note content, titles, paths or secrets.',
  };
}

export async function handleSupportDiagnostics(request: Request, env: Env): Promise<Response> {
  await assertNotRateLimited(request, env, 'support-auth-fail');
  const rawToken = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '').trim() || '';
  if (rawToken.length < 32) {
    await rateLimit(request, env, { scope: 'support-auth-fail', limit: 20 });
    throw new HttpError(401, 'Support mode is disabled or token is missing.');
  }
  const storedRaw = await env.OAUTH_KV.get(SUPPORT_KEY);
  if (!storedRaw) {
    await rateLimit(request, env, { scope: 'support-auth-fail', limit: 20 });
    throw new HttpError(401, 'Support mode is not active.');
  }
  const grant = JSON.parse(storedRaw) as SupportGrant;
  if (Date.now() > Date.parse(grant.expiresAt)) {
    await env.OAUTH_KV.delete(SUPPORT_KEY);
    throw new HttpError(401, 'Support mode session expired.');
  }
  const incomingHash = await digest(rawToken);
  if (!constantTimeEqual(incomingHash, grant.tokenHash)) {
    await rateLimit(request, env, { scope: 'support-auth-fail', limit: 20 });
    throw new HttpError(401, 'Invalid support token.');
  }
  return Response.json(await buildSafeDiagnostics(env));
}

const importItemSchema = z.object({
  filename: z.string().min(1).max(300),
  content: z.string().max(MAX_NOTE_BYTES * 2),
  format: z.enum(['md', 'html', 'txt']).default('md'),
  folder: z.string().max(100).default('Imported'),
});

const importBatchSchema = z.object({
  files: z.array(importItemSchema).min(1).max(50),
});

function renderLayout(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Obsidian Semantic Engine</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { max-width: 780px; margin: 2rem auto; padding: 0 1.25rem 4rem; line-height: 1.55; }
  h1, h2, h3 { line-height: 1.25; }
  .card { border: 1px solid rgba(128,128,128,.35); border-radius: 12px; padding: 1.25rem; margin: 1.25rem 0; }
  .muted { opacity: .75; font-size: .92rem; }
  .badge { display: inline-block; padding: .15rem .55rem; border-radius: 999px; font-size: .82rem; border: 1px solid rgba(128,128,128,.4); }
  .warn { border-left: 4px solid #d97706; padding: .75rem 1rem; background: rgba(217,119,6,.08); border-radius: 6px; margin: .75rem 0; }
  .ok { border-left: 4px solid #16a34a; padding: .75rem 1rem; background: rgba(22,163,74,.08); border-radius: 6px; margin: .75rem 0; }
  label { display: block; font-weight: 600; margin-top: .75rem; }
  input[type=text], input[type=password], textarea { width: 100%; box-sizing: border-box; padding: .6rem .75rem; border-radius: 8px; border: 1px solid rgba(128,128,128,.45); font: inherit; margin-top: .25rem; }
  button, .btn { display: inline-block; padding: .6rem 1rem; border-radius: 8px; border: 1px solid rgba(128,128,128,.45); background: #2563eb; color: #fff; font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; margin-top: .75rem; }
  button.secondary, .btn.secondary { background: transparent; color: inherit; }
  button.danger { background: #dc2626; color: #fff; border-color: #dc2626; }
  .qr { background: #fff; padding: 12px; border-radius: 10px; display: inline-block; max-width: 220px; }
  .qr svg { width: 196px; height: 196px; display: block; }
  pre { overflow-x: auto; padding: .75rem; border-radius: 8px; background: rgba(128,128,128,.12); font-size: .88rem; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .9em; }
  .row { display: flex; gap: .75rem; flex-wrap: wrap; align-items: center; }
</style>
</head>
<body>${body}</body>
</html>`;
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function renderFirstRunPage(origin: string, vaultName = 'My Vault', durableObjectEngine = false, claimConfigured = true): Response {
  const suggestedPassword = randomHex(20);
  const claimNotice = claimConfigured
    ? ''
    : `<div class="warn"><strong>Setup is locked.</strong> This deployment has no setup claim code yet, so nobody can seal it. In the Cloudflare dashboard open this Worker → <em>Settings</em> → <em>Variables and Secrets</em>, add a secret named <code>SETUP_CLAIM_TOKEN</code> with a random value of at least 32 characters, then reload this page. Re-running <code>npm run cf:deploy</code> (or the Cloudflare build) also creates one and prints it in the deploy log.</div>`;
  const body = `
<h1>Welcome to Obsidian Semantic Engine</h1>
<p class="muted">Version ${escapeHtml(APP_VERSION)} · Private self-hosted setup on your own Cloudflare account.</p>

<div class="ok">
  <strong>Privacy guarantee:</strong> Your notes stay in your own Cloudflare account. Nobody else has access, and no note content is ever sent as telemetry.
</div>

<div class="card">
  <h2>Step 1 of 5: Seal your private vault</h2>
  <p>Choose a vault name and save your Owner Password. You will use this password once to connect ChatGPT and whenever you return to this setup page.</p>
  ${claimNotice}
  <form method="post" action="/setup/seal">
    <label>Setup claim code (the <code>SETUP_CLAIM_TOKEN</code> secret you set when deploying, or the code printed in the deploy log)
      <input type="password" name="claim_token" required minlength="32" maxlength="256" autocomplete="off">
    </label>
    <p class="muted">The claim code proves you own this deployment, so nobody who finds the URL first can seal it.</p>
    <label>Vault name
      <input type="text" name="vault_name" value="${escapeHtml(vaultName || 'My Vault')}" required maxlength="80">
    </label>
    <label>Owner Password (at least 32 characters — save this in your password manager)
      <input type="password" id="ownerPassword" name="owner_password" value="${escapeHtml(suggestedPassword)}" required minlength="32" maxlength="128" autocomplete="new-password">
    </label>
    <button class="secondary" type="button" id="toggleOwnerPassword">Show password</button>
    <script>
      document.getElementById('toggleOwnerPassword').onclick = () => {
        const input = document.getElementById('ownerPassword');
        const showing = input.type === 'text';
        input.type = showing ? 'password' : 'text';
        document.getElementById('toggleOwnerPassword').textContent = showing ? 'Show password' : 'Hide password';
      };
    </script>
    <p class="muted">Server address locked to: <code>${escapeHtml(origin)}</code></p>
    <div class="warn">
      <strong>Cloudflare Free Tier defaults:</strong> Read-only ChatGPT access and a 15-minute background catch-up schedule help keep a personal vault inside Cloudflare's free tier. ${durableObjectEngine ? 'This deployment uses cursor delta sync with no fixed 5,000-note cap; Cloudflare provider quotas still apply.' : 'This legacy deployment keeps a 5,000-note safety limit.'}
    </div>
    <button type="submit">Seal &amp; Activate Private Vault</button>
  </form>
</div>`;
  return renderLayout('First-Run Setup', body);
}

function renderLoginPage(errorMessage?: string): Response {
  const body = `
<h1>Obsidian Semantic Engine Setup</h1>
<p class="muted">Version ${escapeHtml(APP_VERSION)} · Sign in with your Owner Password to pair devices, import notes, check updates or manage support mode.</p>
${errorMessage ? `<div class="warn">${escapeHtml(errorMessage)}</div>` : ''}
<div class="card">
  <form method="post" action="/setup/login">
    <label>Owner Password
      <input type="password" name="password" required autocomplete="current-password">
    </label>
    <button type="submit">Open Guided Wizard</button>
  </form>
</div>`;
  return renderLayout('Sign In', body);
}

function renderWizardDashboard(env: Env, origin: string, supportActive: boolean, supportExpiresAt?: string, canRotateToken = false, oauthGrantCount = 0): Response {
  if (isPlaceholderSecret(env.SYNC_TOKEN)) {
    throw new HttpError(503, 'Device sync token is still a placeholder. Seal or rotate your token before pairing.');
  }
  const pairingUri = `obsidian://semantic-engine-setup?server=${encodeURIComponent(origin)}&token=${encodeURIComponent(env.SYNC_TOKEN)}`;
  const qrSvg = renderSVG(pairingUri, { ecc: 'M', border: 2 });
  const mcpUrl = `${origin}/mcp`;
  const guardrailsHtml = FREE_TIER_GUARDRAILS.map(
    g => `<li><strong>${escapeHtml(g.label)}:</strong> ${escapeHtml(g.freeLimit)}<br><span class="muted">${escapeHtml(g.billableWarning)}</span></li>`
  ).join('');

  const body = `
<div class="row" style="justify-content:space-between">
  <div>
    <h1 style="margin-bottom:.25rem">Obsidian Semantic Engine</h1>
    <p class="muted" style="margin-top:0">Vault: <strong>${escapeHtml(env.VAULT_NAME || 'My Vault')}</strong> · Installed: <span class="badge">v${escapeHtml(APP_VERSION)}</span> · Channel: <span class="badge">${escapeHtml(env.UPDATE_CHANNEL || DEFAULT_UPDATE_CHANNEL)}</span></p>
  </div>
  <form method="post" action="/setup/logout"><button class="secondary" type="submit">Sign out</button></form>
</div>

<div class="card">
  <h2>Step 2: Pair Obsidian (Desktop &amp; iPhone)</h2>
  <p>Install the plugin in Obsidian (from <a href="https://github.com/${UPSTREAM_REPO}/releases/latest" target="_blank" rel="noopener">GitHub Releases</a> or BRAT), then pair in one tap:</p>
  <div class="row">
    <a class="btn" id="pairLink" href="${escapeHtml(pairingUri)}">Open in Obsidian (Mac / Windows)</a>
    <button class="secondary" type="button" id="copyTokenBtn">Copy Device Token</button>
    ${canRotateToken ? '<button class="secondary" type="button" id="rotateTokenBtn">Rotate Device Token</button>' : ''}
  </div>
  <p class="muted">On iPhone or iPad, scan this QR code with your camera (generated privately on your own server):</p>
  <div class="qr" id="qrBox">${qrSvg}</div>
</div>

<div class="card">
  <h2>Step 3: Import Existing Notes (Markdown or Apple Notes)</h2>
  <p>Select Markdown (<code>.md</code>), plain text (<code>.txt</code>), or exported <strong>Apple Notes HTML</strong> (<code>.html</code>) files to upload straight into your private vault. No terminal required.</p>
  <p class="muted"><strong>Apple Notes tip:</strong> Export notes using the free <em>Exporter</em> app or Obsidian's official <em>Importer</em> plugin, then drop the exported folder here (up to 50 files per batch; notes over 256 KiB and binary attachments stay local).</p>
  <label>Destination folder inside vault
    <input type="text" id="importFolder" value="Imported">
  </label>
  <label>Choose files (.md, .html, .txt)
    <input type="file" id="importFiles" multiple accept=".md,.markdown,.html,.htm,.txt">
  </label>
  <button type="button" id="importBtn">Import Selected Notes</button>
  <pre id="importOut" style="display:none"></pre>
</div>

<div class="card">
  <h2>Step 4: Connect ChatGPT</h2>
  <ol>
    <li>Open ChatGPT &rarr; <strong>Settings &rarr; Connectors / Apps &rarr; Add custom MCP server</strong>.</li>
    <li>Paste your private MCP URL: <code>${escapeHtml(mcpUrl)}</code></li>
    <li>Approve the login screen with your <strong>Owner Password</strong>. Read-only search is enabled by default.</li>
  </ol>
  <button class="secondary" type="button" onclick="navigator.clipboard.writeText(${JSON.stringify(mcpUrl)})">Copy MCP URL</button>
</div>

<div class="card">
  <h2>Step 5: Ask Your First Semantic Question</h2>
  <p>Test search directly over your imported notes before switching to ChatGPT:</p>
  <input type="text" id="qInput" placeholder="e.g. What did I note about my holiday plans?">
  <button type="button" id="qBtn">Search My Notes</button>
  <pre id="qOut" style="display:none"></pre>
</div>

<div class="card">
  <h2>Updates &amp; Plain-English Changelog</h2>
  <p id="verStatus" class="muted">Checking latest stable release...</p>
  <pre id="changelogBox" style="display:none"></pre>
  <div class="row">
    <button class="secondary" type="button" id="checkReleaseBtn">Check for updates</button>
    <a class="btn secondary" href="https://github.com/${UPSTREAM_REPO}/releases/latest" target="_blank" rel="noopener">View latest release</a>
    ${env.DEPLOY_HOOK_URL ? '<button type="button" id="triggerUpdateBtn">Update Server Now (with backup &amp; rollback)</button>' : ''}
  </div>
  <p class="muted">Server updates back up your vault manifest to R2, run D1 database migrations automatically, and roll back automatically if the health check fails.</p>
</div>

<div class="card">
  <h2>Cost Guardrails (Cloudflare Free Tier)</h2>
  <div class="warn">
    <strong>Stay inside Free Tier:</strong> Your defaults are tuned for a personal vault at $0/month. Confirm before enabling Workers Paid, storing over 10 GB in R2, or indexing thousands of notes in a single day.
  </div>
  <ul>${guardrailsHtml}</ul>
</div>

<div class="card">
  <h2>Connected AI Clients &amp; OAuth Revocation</h2>
  <p id="oauthStatus">Active OAuth connections: <strong>${oauthGrantCount}</strong>. Rotating your Owner Password stops new connections, while revoking here immediately invalidates existing OAuth access and refresh tokens.</p>
  <div class="row">
    <button class="danger" type="button" id="revokeOauthBtn">Revoke All OAuth Connections</button>
    <button class="secondary" type="button" id="refreshOauthBtn">Refresh Connections</button>
  </div>
  <pre id="oauthOut" style="display:none"></pre>
</div>

<div class="card">
  <h2>Privacy Boundary &amp; Opt-In Support Mode</h2>
  <p>No telemetry containing note content is ever collected. Maintainers have zero access to your vault.</p>
  <p id="supportStatus">${supportActive ? `<strong>Support Mode is ACTIVE</strong> (expires ${escapeHtml(supportExpiresAt || '')}). Diagnostics never include note titles, paths or content.` : 'Support Mode is <strong>OFF</strong> (default).'}</p>
  <div class="row">
    <button class="secondary" type="button" id="enableSupportBtn">Enable Support Mode (60 min)</button>
    <button class="danger" type="button" id="revokeSupportBtn">Revoke Support Mode</button>
    <button class="secondary" type="button" id="copyDiagBtn">Copy Safe Diagnostics</button>
  </div>
  <pre id="supportOut" style="display:none"></pre>
</div>

<script>
const postJson = async (url, body) => {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Setup-Action': '1' }, body: JSON.stringify(body || {}) });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
};

let currentSyncToken = ${JSON.stringify(env.SYNC_TOKEN)};
document.getElementById('copyTokenBtn').onclick = () => navigator.clipboard?.writeText(currentSyncToken);
const rotateBtn = document.getElementById('rotateTokenBtn');
if (rotateBtn) rotateBtn.onclick = async () => {
  const r = await postJson('/setup/rotate-token', {});
  if (r.ok && r.data.sync_token) {
    currentSyncToken = r.data.sync_token;
    if (r.data.pairing_uri) document.getElementById('pairLink').setAttribute('href', r.data.pairing_uri);
    if (r.data.qr_svg) document.getElementById('qrBox').innerHTML = r.data.qr_svg;
    alert('Device sync token rotated. Re-pair Obsidian devices with the updated link or QR code.');
  } else {
    alert(r.data.error || 'Could not rotate device token.');
  }
};

async function checkUpdates() {
  const el = document.getElementById('verStatus');
  const box = document.getElementById('changelogBox');
  const res = await fetch('/setup/release-check');
  const d = await res.json().catch(() => ({}));
  if (!d.latest) {
    el.innerHTML = 'Installed: <strong>v${escapeHtml(APP_VERSION)}</strong>. Offline or GitHub unreachable right now. <a href="https://github.com/${UPSTREAM_REPO}/releases" target="_blank" rel="noopener">Open Releases on GitHub</a>.';
    if (d.fallback_changelog) { box.style.display = 'block'; box.textContent = d.fallback_changelog; }
    return;
  }
  el.innerHTML = d.update_available
    ? '<strong>Update available:</strong> v' + d.latest.version + ' (installed: v' + d.current + ').'
    : 'You are up to date on <strong>v' + d.current + '</strong> (latest stable: v' + d.latest.version + ').';
  box.style.display = 'block';
  box.textContent = d.latest.changelog || 'No release notes.';
}
document.getElementById('checkReleaseBtn').onclick = checkUpdates;
checkUpdates();

document.getElementById('importBtn').onclick = async () => {
  const input = document.getElementById('importFiles');
  const out = document.getElementById('importOut');
  const folder = document.getElementById('importFolder').value.trim() || 'Imported';
  if (!input.files || !input.files.length) { out.style.display = 'block'; out.textContent = 'Select at least one .md, .html or .txt file first.'; return; }
  out.style.display = 'block'; out.textContent = 'Importing ' + input.files.length + ' file(s)...';
  const batch = [];
  const skippedLocally = [];
  for (const f of Array.from(input.files).slice(0, 50)) {
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    const format = ext === 'html' || ext === 'htm' ? 'html' : ext === 'txt' ? 'txt' : ext === 'md' || ext === 'markdown' ? 'md' : null;
    if (!format) {
      skippedLocally.push({ filename: f.name, reason: 'Only .md, .txt and .html note exports can be imported here. Sync PDFs and images through Obsidian attachments instead.' });
      continue;
    }
    batch.push({ filename: f.name, content: await f.text(), format, folder });
  }
  if (!batch.length) {
    out.textContent = JSON.stringify({ imported_count: 0, imported: [], skipped: skippedLocally }, null, 2);
    return;
  }
  const r = await postJson('/setup/import', { files: batch });
  if (skippedLocally.length && r.data && Array.isArray(r.data.skipped)) r.data.skipped.push(...skippedLocally);
  out.textContent = JSON.stringify(r.data, null, 2);
};

document.getElementById('qBtn').onclick = async () => {
  const q = document.getElementById('qInput').value.trim();
  const out = document.getElementById('qOut');
  if (!q) return;
  out.style.display = 'block'; out.textContent = 'Searching...';
  const r = await postJson('/setup/search', { query: q });
  out.textContent = JSON.stringify(r.data, null, 2);
};

document.getElementById('enableSupportBtn').onclick = async () => {
  const r = await postJson('/setup/support-mode', { action: 'enable' });
  const out = document.getElementById('supportOut');
  const st = document.getElementById('supportStatus');
  out.style.display = 'block';
  out.textContent = JSON.stringify(r.data, null, 2);
  if (r.ok && r.data.active) {
    st.innerHTML = '<strong>Support Mode is ACTIVE</strong> (expires ' + (r.data.expires_at || 'in 60 min') + '). Diagnostics never include note titles, paths or content.';
  }
};
document.getElementById('revokeSupportBtn').onclick = async () => {
  const r = await postJson('/setup/support-mode', { action: 'revoke' });
  const out = document.getElementById('supportOut');
  const st = document.getElementById('supportStatus');
  out.style.display = 'block';
  out.textContent = JSON.stringify(r.data, null, 2);
  if (r.ok) {
    st.innerHTML = 'Support Mode is <strong>OFF</strong> (revoked).';
  }
};
document.getElementById('copyDiagBtn').onclick = async () => {
  const res = await fetch('/setup/diagnostics');
  const d = await res.json();
  const text = JSON.stringify(d, null, 2);
  await navigator.clipboard?.writeText(text).catch(() => {});
  const out = document.getElementById('supportOut');
  out.style.display = 'block';
  out.textContent = text;
};
const revokeOauthBtn = document.getElementById('revokeOauthBtn');
if (revokeOauthBtn) revokeOauthBtn.onclick = async () => {
  const r = await postJson('/setup/revoke-oauth', { all: true });
  const out = document.getElementById('oauthOut');
  const st = document.getElementById('oauthStatus');
  out.style.display = 'block';
  out.textContent = JSON.stringify(r.data, null, 2);
  if (r.ok) {
    st.innerHTML = 'Active OAuth connections: <strong>0</strong> (all OAuth grants and tokens revoked).';
  }
};
const refreshOauthBtn = document.getElementById('refreshOauthBtn');
if (refreshOauthBtn) refreshOauthBtn.onclick = async () => {
  const res = await fetch('/setup/oauth-grants');
  const d = await res.json().catch(() => ({}));
  const out = document.getElementById('oauthOut');
  const st = document.getElementById('oauthStatus');
  out.style.display = 'block';
  out.textContent = JSON.stringify(d, null, 2);
  if (res.ok && typeof d.count === 'number') {
    st.innerHTML = 'Active OAuth connections: <strong>' + d.count + '</strong>.';
  }
};
const triggerBtn = document.getElementById('triggerUpdateBtn');
if (triggerBtn) triggerBtn.onclick = async () => {
  const r = await postJson('/setup/trigger-update', {});
  alert(r.ok ? 'Server update triggered! Cloudflare will back up your manifest, run migrations, deploy and verify health.' : (r.data.error || 'Could not trigger update.'));
};
</script>`;
  return renderLayout('Guided Wizard', body);
}

export async function handleSetupRoute(
  request: Request,
  runtime: RuntimeConfigResult,
  ctx: ExecutionContext
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = runtime.configured ? endpoint(runtime.env.PUBLIC_URL) : url.origin;

  // Unconfigured one-click deploy: only allow /setup and /setup/seal.
  if (!runtime.configured) {
    if (path === '/setup' && request.method === 'GET') {
      // A seal the coordinator recorded but KV never stored (the KV write failed
      // after the claim): restore it so the owner can sign in.
      const recorded = await recordedSeal(runtime.env);
      if (recorded) {
        await runtime.env.OAUTH_KV.put(SEALED_CONFIG_KEY, JSON.stringify(recorded));
        return new Response(null, { status: 302, headers: { Location: '/setup' } });
      }
      return renderFirstRunPage(
        url.origin,
        runtime.env.VAULT_NAME || 'My Vault',
        runtime.env.STORAGE_BACKEND === 'r2' && runtime.env.VAULT_ENGINE === 'do' && Boolean(runtime.env.VAULT),
        claimConfigured(runtime.env)
      );
    }
    if (path === '/setup/seal' && request.method === 'POST') {
      assertSameOriginPost(request, url.origin);
      if (!claimConfigured(runtime.env)) {
        throw new HttpError(503, 'Setup is locked: add a SETUP_CLAIM_TOKEN secret (at least 32 random characters) to this Worker, then seal with that code.');
      }
      await rateLimit(request, runtime.env, { scope: 'setup-seal', limit: 10 });
      const existing = await runtime.env.OAUTH_KV.get(SEALED_CONFIG_KEY);
      if (existing) throw new HttpError(409, 'Vault is already sealed. Sign in with your Owner Password.');
      const form = await request.formData();
      const claimToken = String(form.get('claim_token') || '').trim();
      if (!(await secretMatches(claimToken, String(runtime.env.SETUP_CLAIM_TOKEN).trim()))) {
        throw new HttpError(403, 'Incorrect setup claim code. Use the SETUP_CLAIM_TOKEN secret of this deployment.');
      }
      const vaultName = String(form.get('vault_name') || 'My Vault').trim().slice(0, 80) || 'My Vault';
      const ownerPassword = String(form.get('owner_password') || '').trim();
      if (isPlaceholderSecret(ownerPassword)) {
        throw new HttpError(400, 'Choose a real random Owner Password of at least 32 characters (placeholder values are not allowed).');
      }
      const sealed: SealedConfig = {
        publicUrl: url.origin,
        ownerPassword,
        syncToken: randomHex(32),
        vaultName,
        enableWrites: false,
        updateChannel: DEFAULT_UPDATE_CHANNEL,
        sealedAt: new Date().toISOString(),
      };
      // The Durable Object decides the single winner atomically; KV (eventually
      // consistent, no compare-and-set) only stores the result.
      if (!(await claimSealAtomically(runtime.env, sealed))) {
        throw new HttpError(409, 'Vault is already sealed. Sign in with your Owner Password.');
      }
      await runtime.env.OAUTH_KV.put(SEALED_CONFIG_KEY, JSON.stringify(sealed));
      const sessionToken = randomHex(32);
      await runtime.env.OAUTH_KV.put(SESSION_PREFIX + (await digest(sessionToken)), '1', { expirationTtl: 7200 });
      return new Response(null, {
        status: 302,
        headers: {
          Location: '/setup',
          'Set-Cookie': `ose_setup_session=${sessionToken}; HttpOnly; Secure; SameSite=Strict; Path=/setup; Max-Age=7200`,
        },
      });
    }
    return new Response(null, { status: 302, headers: { Location: '/setup' } });
  }

  // Configured: handle login / logout
  if (path === '/setup/login' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    await assertNotRateLimited(request, runtime.env, 'setup-login');
    const form = await request.formData();
    const rawPassword = String(form.get('password') || '');
    const password = runtime.env.OWNER_PASSWORD === runtime.env.OWNER_PASSWORD.trim() ? rawPassword.trim() : rawPassword;
    if (!(await secretMatches(password, runtime.env.OWNER_PASSWORD))) {
      await rateLimit(request, runtime.env, { scope: 'setup-login', limit: 20 });
      return renderLoginPage('Incorrect Owner Password. Please try again.');
    }
    const sessionToken = randomHex(32);
    await runtime.env.OAUTH_KV.put(SESSION_PREFIX + (await digest(sessionToken)), '1', { expirationTtl: 7200 });
    return new Response(null, {
      status: 302,
      headers: {
        Location: '/setup',
        'Set-Cookie': `ose_setup_session=${sessionToken}; HttpOnly; Secure; SameSite=Strict; Path=/setup; Max-Age=7200`,
      },
    });
  }

  if (path === '/setup/logout' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    const token = getCookie(request, 'ose_setup_session');
    if (token) await runtime.env.OAUTH_KV.delete(SESSION_PREFIX + (await digest(token)));
    return new Response(null, {
      status: 302,
      headers: {
        Location: '/setup',
        'Set-Cookie': 'ose_setup_session=; HttpOnly; Secure; SameSite=Strict; Path=/setup; Max-Age=0',
      },
    });
  }

  // All remaining /setup/* endpoints require an authenticated owner session.
  const authed = await verifySession(request, runtime.env);
  if (!authed) {
    if (path === '/setup' && request.method === 'GET') return renderLoginPage();
    throw new HttpError(401, 'Sign in to /setup with your Owner Password.');
  }

  if (path === '/setup' && request.method === 'GET') {
    const rawSupport = await runtime.env.OAUTH_KV.get(SUPPORT_KEY);
    const grant = rawSupport ? (JSON.parse(rawSupport) as SupportGrant) : null;
    const active = !!grant && Date.now() < Date.parse(grant.expiresAt);
    const oauthGrants = await listOAuthGrants(runtime.env).catch(() => []);
    return renderWizardDashboard(runtime.env, origin, active, grant?.expiresAt, runtime.source === 'kv', oauthGrants.length);
  }

  if (path === '/setup/oauth-grants' && request.method === 'GET') {
    const grants = await listOAuthGrants(runtime.env);
    return Response.json({ count: grants.length, grants });
  }

  if (path === '/setup/revoke-oauth' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    const body = z.object({
      all: z.boolean().optional(),
      grant_id: z.string().min(8).max(128).optional(),
    }).parse(await request.json().catch(() => ({})));
    if (body.grant_id) {
      const result = await revokeOAuthGrant(runtime.env, body.grant_id);
      return Response.json({ revoked: true, scope: 'single', grant_id: body.grant_id, ...result });
    }
    if (body.all) {
      const result = await revokeAllOAuthGrants(runtime.env);
      return Response.json({ revoked: true, scope: 'all', ...result });
    }
    throw new HttpError(400, 'Specify { "all": true } or { "grant_id": "..." }.');
  }

  if (path === '/setup/rotate-token' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    const raw = await runtime.env.OAUTH_KV.get(SEALED_CONFIG_KEY);
    if (!raw) throw new HttpError(400, 'Device sync token is managed via Wrangler secrets. Rotate with wrangler secret put SYNC_TOKEN.');
    const sealed = JSON.parse(raw) as SealedConfig;
    const nextToken = randomHex(32);
    sealed.syncToken = nextToken;
    await runtime.env.OAUTH_KV.put(SEALED_CONFIG_KEY, JSON.stringify(sealed));
    await updateRecordedSeal(runtime.env, sealed);
    const pairingUri = `obsidian://semantic-engine-setup?server=${encodeURIComponent(origin)}&token=${encodeURIComponent(nextToken)}`;
    return Response.json({
      rotated: true,
      sync_token: nextToken,
      pairing_uri: pairingUri,
      qr_svg: renderSVG(pairingUri, { ecc: 'M', border: 2 }),
    });
  }

  if (path === '/setup/release-check' && request.method === 'GET') {
    const { release, source } = await fetchLatestRelease(APP_VERSION);
    return Response.json({
      current: APP_VERSION,
      channel: runtime.env.UPDATE_CHANNEL || DEFAULT_UPDATE_CHANNEL,
      latest: release,
      source,
      update_available: release ? isNewerVersion(release.version, APP_VERSION) : false,
      fallback_changelog: EMBEDDED_CHANGELOG,
      releases_url: `https://github.com/${UPSTREAM_REPO}/releases`,
    });
  }

  if (path === '/setup/diagnostics' && request.method === 'GET') {
    return Response.json(await buildSafeDiagnostics(runtime.env));
  }

  if (path === '/setup/import' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    const body = importBatchSchema.parse(await request.json());
    const vault = openVault(runtime.env);
    const imported: string[] = [];
    const skipped: { filename: string; reason: string }[] = [];
    const usedBatchPathsLower = new Set<string>();

    for (const item of body.files) {
      const validation = validateImportFile(item.filename, item.content, item.format);
      if (!validation.ok) {
        skipped.push({ filename: item.filename, reason: validation.reason });
        continue;
      }
      const baseTargetPath = sanitiseImportFilename(item.filename, item.folder);
      let targetPath = baseTargetPath;
      if (usedBatchPathsLower.has(targetPath.toLowerCase())) {
        const stem = baseTargetPath.replace(/\.md$/i, '');
        let suffix = 2;
        while (usedBatchPathsLower.has(`${stem} (${suffix}).md`.toLowerCase())) suffix++;
        targetPath = `${stem} (${suffix}).md`;
      }
      const baseTitle = targetPath.split('/').pop()!.replace(/\.md$/i, '');
      const markdown = validation.format === 'html' ? htmlToMarkdown(item.content, baseTitle) : item.content;
      if (new TextEncoder().encode(markdown).length > MAX_NOTE_BYTES) {
        skipped.push({ filename: item.filename, reason: 'Exceeds 256 KiB limit; keep locally or split.' });
        continue;
      }
      try {
        let existingSha: string | null = null;
        try {
          existingSha = (await vault.read(targetPath)).sha;
        } catch (e) {
          if (!(e instanceof HttpError && e.status === 404)) throw e;
        }
        await vault.write(targetPath, markdown, existingSha);
        usedBatchPathsLower.add(targetPath.toLowerCase());
        imported.push(targetPath);
      } catch (e) {
        skipped.push({ filename: item.filename, reason: e instanceof Error ? e.message : 'Skipped.' });
      }
    }
    if (imported.length) requestSync(runtime.env, ctx);
    return Response.json({ imported_count: imported.length, imported, skipped, indexing_queued: imported.length > 0 });
  }

  if (path === '/setup/search' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    const { query } = z.object({ query: z.string().trim().min(1).max(500) }).parse(await request.json());
    try {
      return Response.json(await searchNotes(runtime.env, { query, limit: 5 }));
    } catch (e) {
      const quotaMsg = formatD1QuotaError(e);
      if (quotaMsg) throw new HttpError(429, quotaMsg);
      throw e;
    }
  }

  if (path === '/setup/support-mode' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    const { action } = z.object({ action: z.enum(['enable', 'revoke']) }).parse(await request.json());
    if (action === 'revoke') {
      await runtime.env.OAUTH_KV.delete(SUPPORT_KEY);
      return Response.json({ active: false, message: 'Support Mode revoked immediately.' });
    }
    const token = randomHex(24);
    const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
    const grant: SupportGrant = { tokenHash: await digest(token), enabledAt: new Date().toISOString(), expiresAt };
    await runtime.env.OAUTH_KV.put(SUPPORT_KEY, JSON.stringify(grant), { expirationTtl: 3600 });
    return Response.json({
      active: true,
      expires_at: expiresAt,
      diagnostics_endpoint: `${origin}/support/diagnostics`,
      bearer_token: token,
      privacy_notice: 'Read-only health and error-category summary only. Zero note content, titles, paths or vault secrets.',
    });
  }

  if (path === '/setup/trigger-update' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    if (!runtime.env.DEPLOY_HOOK_URL) {
      throw new HttpError(400, 'No Cloudflare Deploy Hook URL is configured. Trigger the update from your GitHub repository Actions tab.');
    }
    const hookUrl = new URL(runtime.env.DEPLOY_HOOK_URL);
    if (hookUrl.protocol !== 'https:' || !hookUrl.hostname.endsWith('cloudflare.com')) {
      throw new HttpError(400, 'Deploy Hook URL must be an HTTPS Cloudflare endpoint.');
    }
    // Back up VaultCoordinator DO snapshot (or legacy R2 manifest) before triggering remote rebuild.
    let backedUp = false;
    let snapshotKey: string | undefined;
    if (runtime.env.STORAGE_BACKEND === 'r2' && runtime.env.VAULT_R2) {
      if (runtime.env.VAULT_ENGINE === 'do' && runtime.env.VAULT) {
        const snap = await new DurableVaultClient(runtime.env).exportBackupSnapshot();
        backedUp = true;
        snapshotKey = snap.key;
      } else {
        const vault = new R2Vault(runtime.env);
        const manifestObj = await runtime.env.VAULT_R2.get('vault/manifest.json');
        if (manifestObj) {
          snapshotKey = `vault/backups/pre-update-v${APP_VERSION}-${Date.now()}.json`;
          await runtime.env.VAULT_R2.put(snapshotKey, await manifestObj.text());
          backedUp = true;
        }
        void vault;
      }
    }
    const res = await fetch(hookUrl.toString(), { method: 'POST' });
    if (!res.ok) throw new HttpError(502, 'Could not trigger Cloudflare Deploy Hook.');
    return Response.json({ triggered: true, backed_up: backedUp, ...(snapshotKey ? { snapshot_key: snapshotKey } : {}) });
  }

  return new Response('Not found', { status: 404 });
}
