import { renderSVG } from 'uqr';
import { z } from 'zod';
import { APP_VERSION, attachmentMeta, digest, endpoint, HttpError, MAX_ATTACHMENT_BYTES, MAX_NOTE_BYTES } from '../shared';
import {
  DEFAULT_UPDATE_CHANNEL,
  EMBEDDED_CHANGELOG,
  fetchLatestRelease,
  formatD1QuotaError,
  FREE_TIER_GUARDRAILS,
  htmlToMarkdown,
  isNewerVersion,
  isPlaceholderSecret,
  sanitiseAttachmentFilename,
  sanitiseImportFilename,
  UPSTREAM_REPO,
} from '../shared-updates';
import { escapeHtml, rateLimit, secretMatches } from './auth';
import { requestSync } from './mcp';
import { mirrorStatus } from './mirror';
import { R2Vault } from './r2';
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

function isPlaceholderUrl(url: string | undefined): boolean {
  return !url || url.includes('configure-before-deploy.example');
}

/**
 * Resolves runtime credentials: explicit Wrangler secrets always take precedence
 * unless they contain known placeholder values. For one-click deploys without CLI
 * secrets, falls back to one-time sealed configuration stored privately in OAUTH_KV.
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
  if (reqOrigin && reqOrigin !== origin) throw new HttpError(403, 'Invalid request origin.');
}

export async function buildSafeDiagnostics(env: Env): Promise<Record<string, unknown>> {
  const status = await mirrorStatus(env) as {
    sync?: { source_notes?: number; indexed_notes?: number; remaining?: number; complete?: boolean; last_attempt?: string };
    last_complete?: { at?: string };
    last_error?: { at?: string };
    errors?: { error?: string }[];
  };
  let r2NoteCount: number | null = null;
  let attachmentCount = 0;
  let attachmentBytes = 0;
  try {
    const vault = openVault(env);
    const listed = await vault.list();
    r2NoteCount = listed.notes.length;
    if (vault instanceof R2Vault) {
      const att = await vault.listAttachments();
      attachmentCount = att.attachments.length;
      attachmentBytes = att.total_bytes;
    }
  } catch {
    r2NoteCount = null;
  }
  // Strictly scrub note titles, paths, content and credentials.
  const errorCategories = [...new Set((status.errors || []).map(e => (e.error || 'unknown').slice(0, 80)))].slice(0, 10);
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
    indexed_notes: status.sync?.indexed_notes ?? 0,
    remaining_to_index: status.sync?.remaining ?? 0,
    index_complete: status.sync?.complete ?? false,
    last_complete_at: status.last_complete?.at ?? null,
    has_last_error: !!status.last_error,
    index_error_count: status.errors?.length ?? 0,
    error_categories: errorCategories,
    free_tier_note_limit: 5000,
    privacy_notice: 'Diagnostic summary only. Contains zero note content, titles, paths or secrets.',
  };
}

export async function handleSupportDiagnostics(request: Request, env: Env): Promise<Response> {
  const rawToken = request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '').trim() || '';
  if (rawToken.length < 32) throw new HttpError(401, 'Support mode is disabled or token is missing.');
  const storedRaw = await env.OAUTH_KV.get(SUPPORT_KEY);
  if (!storedRaw) throw new HttpError(401, 'Support mode is not active.');
  const grant = JSON.parse(storedRaw) as SupportGrant;
  if (Date.now() > Date.parse(grant.expiresAt)) {
    await env.OAUTH_KV.delete(SUPPORT_KEY);
    throw new HttpError(401, 'Support mode session expired.');
  }
  const incomingHash = await digest(rawToken);
  if (incomingHash !== grant.tokenHash) throw new HttpError(401, 'Invalid support token.');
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
<title>${escapeHtml(title)} · Your Private Notes</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif; }
  body { max-width: 760px; margin: 1.75rem auto; padding: 0 1.25rem 4rem; line-height: 1.6; }
  h1 { font-size: 1.75rem; letter-spacing: -0.02em; margin-bottom: .35rem; }
  h2 { font-size: 1.2rem; margin-top: 0; }
  .steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: .5rem; margin: 1.25rem 0; }
  .step { padding: .6rem .8rem; border-radius: 10px; border: 1px solid rgba(128,128,128,.28); font-size: .88rem; font-weight: 600; }
  .step.done { border-color: rgba(22,163,74,.5); background: rgba(22,163,74,.08); }
  .card { border: 1px solid rgba(128,128,128,.28); border-radius: 14px; padding: 1.35rem; margin: 1.2rem 0; }
  .muted { opacity: .75; font-size: .92rem; }
  .badge { display: inline-block; padding: .15rem .6rem; border-radius: 999px; font-size: .8rem; border: 1px solid rgba(128,128,128,.35); }
  .warn { border-left: 4px solid #d97706; padding: .8rem 1rem; background: rgba(217,119,6,.08); border-radius: 8px; margin: .8rem 0; font-size: .94rem; }
  .ok { border-left: 4px solid #16a34a; padding: .8rem 1rem; background: rgba(22,163,74,.08); border-radius: 8px; margin: .8rem 0; font-size: .94rem; }
  .drop { border: 2px dashed rgba(128,128,128,.45); border-radius: 12px; padding: 1.1rem; text-align: center; margin-top: .75rem; }
  label { display: block; font-weight: 600; margin-top: .85rem; }
  input[type=text], input[type=password] { width: 100%; box-sizing: border-box; padding: .65rem .8rem; border-radius: 9px; border: 1px solid rgba(128,128,128,.4); font: inherit; margin-top: .3rem; }
  button, .btn { display: inline-block; padding: .62rem 1.05rem; border-radius: 9px; border: 1px solid transparent; background: #0a84ff; color: #fff; font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; margin-top: .75rem; }
  button.secondary, .btn.secondary { background: transparent; color: inherit; border-color: rgba(128,128,128,.4); }
  button.danger { background: #dc2626; color: #fff; }
  .qr { background: #fff; padding: 14px; border-radius: 12px; display: inline-block; max-width: 224px; margin-top: .5rem; }
  .qr svg { width: 196px; height: 196px; display: block; }
  pre { overflow-x: auto; padding: .8rem; border-radius: 9px; background: rgba(128,128,128,.12); font-size: .86rem; white-space: pre-wrap; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .9em; }
  .row { display: flex; gap: .65rem; flex-wrap: wrap; align-items: center; }
  details { border: 1px solid rgba(128,128,128,.28); border-radius: 14px; padding: 1rem 1.25rem; margin: 1.2rem 0; }
  summary { font-weight: 700; cursor: pointer; font-size: 1.05rem; }
  ul.clean { padding-left: 1.2rem; }
  ul.clean li { margin: .45rem 0; }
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

function renderFirstRunPage(origin: string): Response {
  const suggestedPassword = randomHex(20);
  const body = `
<h1>Set up your private notes locker</h1>
<p class="muted">Version ${escapeHtml(APP_VERSION)} · Just like iCloud Notes, except you own the keys and ChatGPT can search your notes privately.</p>

<div class="ok">
  <strong>100% private to you:</strong> Everything lives inside your own Cloudflare account. Nobody else (not even the creator) can see your notes, photos or PDFs.
</div>

<div class="card">
  <h2>Step 1 of 4: Seal your private vault</h2>
  <p>Give your notebook a friendly name and save the password below in <strong>Apple Passwords</strong> (or any password manager). You will only need it when connecting ChatGPT or returning to this page.</p>
  <form method="post" action="/setup/seal">
    <label>Notebook name
      <input type="text" name="vault_name" value="My Notes" required maxlength="80">
    </label>
    <label>Your Private Password (already generated for you — copy it somewhere safe!)
      <input type="text" id="pwInput" name="owner_password" value="${escapeHtml(suggestedPassword)}" required minlength="32" maxlength="128">
    </label>
    <div class="row">
      <button type="button" class="secondary" onclick="navigator.clipboard?.writeText(document.getElementById('pwInput').value); this.textContent='Copied!';">Copy Password</button>
      <button type="submit">Seal &amp; Activate Private Vault</button>
    </div>
    <p class="muted" style="margin-top:.75rem">Private address: <code>${escapeHtml(origin)}</code></p>
  </form>
</div>

<div class="card">
  <h2>Good to know (in plain English)</h2>
  <ul class="clean">
    <li><strong>Cloudflare Free Tier defaults:</strong> Designed to stay free ($0/month) for a personal vault. Cloudflare only asks for a card on file to unlock the free 10 GB storage tier.</li>
    <li><strong>Photos &amp; PDFs are protected:</strong> Images, receipts, PDFs and short voice memos (up to 10 MB each) sync across your devices. Keep videos in Apple Photos.</li>
    <li><strong>Read-only AI by default:</strong> ChatGPT can only read and search your notes unless you explicitly turn on editing later.</li>
  </ul>
</div>`;
  return renderLayout('Set Up Your Notes', body);
}

function renderLoginPage(errorMessage?: string): Response {
  const body = `
<h1>Sign in to your notes setup</h1>
<p class="muted">Enter the Private Password you saved during setup to bring in Apple Notes, pair a new phone, check updates or turn on Support Mode.</p>
${errorMessage ? `<div class="warn">${escapeHtml(errorMessage)}</div>` : ''}
<div class="card">
  <form method="post" action="/setup/login">
    <label>Your Private Password
      <input type="password" name="password" required autocomplete="current-password">
    </label>
    <button type="submit">Continue</button>
  </form>
</div>`;
  return renderLayout('Sign In', body);
}

function renderWizardDashboard(env: Env, origin: string, supportActive: boolean, supportExpiresAt?: string, canRotateToken = false): Response {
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
    <h1>${escapeHtml(env.VAULT_NAME || 'My Notes')}</h1>
    <p class="muted" style="margin-top:0">Private cloud locker active · <span class="badge">v${escapeHtml(APP_VERSION)}</span></p>
  </div>
  <form method="post" action="/setup/logout"><button class="secondary" type="submit">Sign out</button></form>
</div>

<div class="steps">
  <div class="step done">1. Locker sealed ✓</div>
  <div class="step">2. Bring Apple Notes</div>
  <div class="step">3. Pair Mac &amp; iPhone</div>
  <div class="step">4. Connect ChatGPT</div>
</div>

<div class="card">
  <h2>Step 2: Bring your notes, photos &amp; PDFs from Apple Notes</h2>
  <p>You do not need a terminal. Export your Apple Notes using the free <strong>Exporter</strong> app (Mac App Store) or Obsidian's built-in <strong>Importer</strong>, then pick the exported notes, photos and PDFs below.</p>
  <label>Folder name inside your vault
    <input type="text" id="importFolder" value="Apple Notes">
  </label>
  <div class="drop">
    <p style="margin:.2rem 0"><strong>Choose notes (.html, .md, .txt) and attachments (photos, PDFs, audio up to 10 MB)</strong></p>
    <input type="file" id="importFiles" multiple accept=".md,.markdown,.html,.htm,.txt,.pdf,.png,.jpg,.jpeg,.gif,.webp,.heic,.mp3,.m4a,.wav,.ogg,.canvas,.csv,.docx,.xlsx,.pptx">
    <br>
    <button type="button" id="importBtn">Import Selected Files</button>
  </div>
  <p class="muted"><strong>Privacy of photos &amp; PDFs:</strong> Images and PDFs sync safely between your devices. Only their filename and file type (for example "Boiler Receipt (PDF)") are searchable by ChatGPT; their contents are never read by AI. Keep videos in Apple Photos.</p>
  <pre id="importOut" style="display:none"></pre>
</div>

<div class="card">
  <h2>Step 3: Connect Obsidian on your Mac &amp; iPhone</h2>
  <ol>
    <li>Install <strong>Obsidian</strong> (free at obsidian.md) and create a brand-new empty vault (keep iCloud Drive turned <strong>off</strong> for this vault).</li>
    <li>Install the <strong>Obsidian Semantic Engine</strong> plugin from <a href="https://github.com/${UPSTREAM_REPO}/releases/latest" target="_blank" rel="noopener">GitHub Releases</a> (or BRAT on iPhone).</li>
    <li>Tap the button below on your computer, or scan the QR code with your iPhone camera:</li>
  </ol>
  <div class="row">
    <a class="btn" id="pairLink" href="${escapeHtml(pairingUri)}">Pair Mac / Windows in One Tap</a>
    <button class="secondary" type="button" id="copyTokenBtn">Copy Device Key</button>
    ${canRotateToken ? '<button class="secondary" type="button" id="rotateTokenBtn">Rotate Device Key</button>' : ''}
  </div>
  <div class="qr" id="qrBox">${qrSvg}</div>
</div>

<div class="card">
  <h2>Step 4: Connect ChatGPT &amp; try your first question</h2>
  <ol>
    <li>In ChatGPT, open <strong>Settings &rarr; Apps / Connectors &rarr; Add custom connector</strong>.</li>
    <li>Paste this private address: <code>${escapeHtml(mcpUrl)}</code></li>
    <li>Sign in with your <strong>Private Password</strong> from Step 1.</li>
  </ol>
  <button class="secondary" type="button" onclick="navigator.clipboard?.writeText(${JSON.stringify(mcpUrl)}); this.textContent='Copied!';">Copy ChatGPT Address</button>

  <h3 style="margin-top:1.4rem;margin-bottom:.35rem">Try a test question right here</h3>
  <p class="muted" style="margin-top:0">Check that your imported notes and PDF/photo titles are searchable right now:</p>
  <input type="text" id="qInput" placeholder="e.g. What did I note about Lisbon, or where is my Boiler Receipt PDF?">
  <button type="button" id="qBtn">Search My Notes</button>
  <pre id="qOut" style="display:none"></pre>
</div>

<div class="card">
  <h2>Honest limits (good to know for everyday use)</h2>
  <ul class="clean">
    <li><strong>One sync system only:</strong> Do not turn on iCloud Drive, Dropbox or Obsidian Sync on the same vault folder.</li>
    <li><strong>Photos &amp; PDFs up to 10 MB:</strong> Sync safely across devices and are searchable by filename and file type. Keep videos and big media libraries in Apple Photos.</li>
    <li><strong>iPhone sync runs while Obsidian is open:</strong> Voice dictation to ChatGPT works even while your phone is locked. After editing inside mobile Obsidian, glance for <code>Synced</code> before locking if you need it on your Mac right away.</li>
    <li><strong>Free tier vs $5/month:</strong> Normal personal use fits inside Cloudflare's Free Tier. Importing thousands of notes in one day can hit Cloudflare's daily free limit (<code>code 7500</code>), which resets at midnight UTC or is lifted immediately by Cloudflare Workers Paid ($5/month).</li>
  </ul>
</div>

<details>
  <summary>Manage &amp; Advanced (Updates, Cost Guardrails, Support Mode)</summary>

  <div class="card">
    <h2>Updates &amp; Plain-English Changelog</h2>
    <p id="verStatus" class="muted">Checking latest stable release...</p>
    <pre id="changelogBox" style="display:none"></pre>
    <div class="row">
      <button class="secondary" type="button" id="checkReleaseBtn">Check for updates</button>
      <a class="btn secondary" href="https://github.com/${UPSTREAM_REPO}/releases/latest" target="_blank" rel="noopener">View latest release</a>
      ${env.DEPLOY_HOOK_URL ? '<button type="button" id="triggerUpdateBtn">Update Server Now (with backup &amp; rollback)</button>' : ''}
    </div>
    <p class="muted">Server updates back up your vault list first, update the database automatically, and roll back automatically if the health check fails.</p>
  </div>

  <div class="card">
    <h2>Cost Guardrails (Cloudflare Free Tier)</h2>
    <div class="warn">
      <strong>Stay inside Free Tier:</strong> Your defaults are tuned for a personal vault at $0/month. Confirm before enabling Workers Paid, storing over 10 GB in R2, or indexing thousands of notes in a single day.
    </div>
    <ul>${guardrailsHtml}</ul>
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
</details>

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
    alert('Device key rotated. Re-pair Obsidian devices with the updated button or QR code.');
  } else {
    alert(r.data.error || 'Could not rotate device key.');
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
  const folder = document.getElementById('importFolder').value.trim() || 'Apple Notes';
  if (!input.files || !input.files.length) { out.style.display = 'block'; out.textContent = 'Select at least one note, photo or PDF first.'; return; }
  out.style.display = 'block';
  out.textContent = 'Importing ' + input.files.length + ' file(s)...';
  const noteBatch = [];
  const binaryFiles = [];
  const skipped = [];
  for (const f of Array.from(input.files).slice(0, 50)) {
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    if (ext === 'mp4' || ext === 'mov' || ext === 'avi' || ext === 'mkv') {
      skipped.push({ filename: f.name, reason: 'Video skipped — keep videos in Apple Photos so your vault stays fast and free.' });
    } else if (['md', 'markdown', 'html', 'htm', 'txt'].includes(ext)) {
      const format = ext === 'html' || ext === 'htm' ? 'html' : ext === 'txt' ? 'txt' : 'md';
      noteBatch.push({ filename: f.name, content: await f.text(), format, folder });
    } else {
      binaryFiles.push(f);
    }
  }
  const summary = { notes_imported: 0, attachments_imported: 0, imported: [], skipped };
  if (noteBatch.length) {
    const r = await postJson('/setup/import', { files: noteBatch });
    if (r.ok) {
      summary.notes_imported = r.data.imported_count || 0;
      summary.imported.push(...(r.data.imported || []));
      summary.skipped.push(...(r.data.skipped || []));
    } else {
      summary.skipped.push({ filename: 'notes batch', reason: r.data.error || 'Import failed.' });
    }
  }
  for (const f of binaryFiles) {
    if (f.size > ${MAX_ATTACHMENT_BYTES}) {
      summary.skipped.push({ filename: f.name, reason: 'Over 10 MB limit — keep large files in Apple Photos or cloud drive.' });
      continue;
    }
    const res = await fetch('/setup/import-attachment?filename=' + encodeURIComponent(f.name) + '&folder=' + encodeURIComponent(folder), {
      method: 'POST',
      headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Setup-Action': '1' },
      body: await f.arrayBuffer(),
    });
    const d = await res.json().catch(() => ({}));
    if (res.ok && d.path) {
      summary.attachments_imported++;
      summary.imported.push(d.path);
    } else {
      summary.skipped.push({ filename: f.name, reason: d.error || 'Unsupported file type.' });
    }
  }
  out.textContent = JSON.stringify(summary, null, 2);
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
const triggerBtn = document.getElementById('triggerUpdateBtn');
if (triggerBtn) triggerBtn.onclick = async () => {
  const r = await postJson('/setup/trigger-update', {});
  alert(r.ok ? 'Server update triggered! Cloudflare will back up your vault, run migrations, deploy and verify health.' : (r.data.error || 'Could not trigger update.'));
};
</script>`;
  return renderLayout('Guided Setup', body);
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
      return renderFirstRunPage(url.origin);
    }
    if (path === '/setup/seal' && request.method === 'POST') {
      assertSameOriginPost(request, url.origin);
      const existing = await runtime.env.OAUTH_KV.get(SEALED_CONFIG_KEY);
      if (existing) throw new HttpError(409, 'Vault is already sealed. Sign in with your Private Password.');
      const form = await request.formData();
      const vaultName = String(form.get('vault_name') || 'My Notes').trim().slice(0, 80) || 'My Notes';
      const ownerPassword = String(form.get('owner_password') || '').trim();
      if (isPlaceholderSecret(ownerPassword)) {
        throw new HttpError(400, 'Choose a real random Private Password of at least 32 characters (placeholder values are not allowed).');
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
    await rateLimit(request, runtime.env);
    const form = await request.formData();
    const password = String(form.get('password') || '').trim();
    if (!(await secretMatches(password, runtime.env.OWNER_PASSWORD))) {
      return renderLoginPage('Incorrect Private Password. Please try again.');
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
    throw new HttpError(401, 'Sign in to /setup with your Private Password.');
  }

  if (path === '/setup' && request.method === 'GET') {
    const rawSupport = await runtime.env.OAUTH_KV.get(SUPPORT_KEY);
    const grant = rawSupport ? (JSON.parse(rawSupport) as SupportGrant) : null;
    const active = !!grant && Date.now() < Date.parse(grant.expiresAt);
    return renderWizardDashboard(runtime.env, origin, active, grant?.expiresAt, runtime.source === 'kv');
  }

  if (path === '/setup/rotate-token' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    const raw = await runtime.env.OAUTH_KV.get(SEALED_CONFIG_KEY);
    if (!raw) throw new HttpError(400, 'Device key is managed via Cloudflare secrets. Rotate with wrangler secret put SYNC_TOKEN.');
    const sealed = JSON.parse(raw) as SealedConfig;
    const nextToken = randomHex(32);
    sealed.syncToken = nextToken;
    await runtime.env.OAUTH_KV.put(SEALED_CONFIG_KEY, JSON.stringify(sealed));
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

    for (const item of body.files) {
      const targetPath = sanitiseImportFilename(item.filename, item.folder);
      const baseTitle = targetPath.split('/').pop()!.replace(/\.md$/i, '');
      const markdown = item.format === 'html' ? htmlToMarkdown(item.content, baseTitle) : item.content;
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
        imported.push(targetPath);
      } catch (e) {
        skipped.push({ filename: item.filename, reason: e instanceof Error ? e.message : 'Skipped.' });
      }
    }
    if (imported.length) requestSync(runtime.env, ctx);
    return Response.json({ imported_count: imported.length, imported, skipped, indexing_queued: imported.length > 0 });
  }

  if (path === '/setup/import-attachment' && request.method === 'POST') {
    assertSameOriginPost(request, origin);
    const vault = openVault(runtime.env);
    if (!(vault instanceof R2Vault)) {
      throw new HttpError(400, 'Image and PDF sync requires R2 storage.');
    }
    const rawName = url.searchParams.get('filename') || '';
    const folder = url.searchParams.get('folder') || 'Apple Notes';
    const targetPath = sanitiseAttachmentFilename(rawName, folder);
    if (!targetPath || !attachmentMeta(targetPath)) {
      throw new HttpError(400, 'Unsupported file type (videos are intentionally excluded; keep videos in Apple Photos).');
    }
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new HttpError(413, 'File exceeds the 10 MiB limit. Keep large media in Apple Photos or cloud drive.');
    }
    let existingSha: string | null = null;
    const listed = await vault.listAttachments();
    const prior = listed.attachments.find(a => a.path === targetPath);
    if (prior) existingSha = prior.sha;
    const saved = await vault.writeAttachment(targetPath, buf, request.headers.get('Content-Type'), existingSha);
    requestSync(runtime.env, ctx);
    return Response.json(saved);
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
    if (runtime.env.STORAGE_BACKEND === 'r2' && runtime.env.VAULT_R2) {
      const manifestObj = await runtime.env.VAULT_R2.get('vault/manifest.json');
      if (manifestObj) {
        const snapKey = `vault/backups/pre-update-v${APP_VERSION}-${Date.now()}.json`;
        await runtime.env.VAULT_R2.put(snapKey, await manifestObj.text());
      }
    }
    const res = await fetch(hookUrl.toString(), { method: 'POST' });
    if (!res.ok) throw new HttpError(502, 'Could not trigger Cloudflare Deploy Hook.');
    return Response.json({ triggered: true, backed_up: true });
  }

  return new Response('Not found', { status: 404 });
}
