import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { platform } from 'node:os';
import { pathToFileURL } from 'node:url';
import { renderSVG } from 'uqr';
import {
  buildPairingUri,
  checkCloudflareAuth,
  discoverObsidianVaults,
  installObsidianPlugin,
  listLocalDeployments,
  provisionAndDeploy,
  readDeploymentCredentials,
  startCloudflareLogin,
  verifyDeployment,
} from './core';
import { APP_VERSION } from '../shared';

function openBrowser(url: string) {
  const os = platform();
  const cmd = os === 'darwin' ? 'open' : os === 'win32' ? 'cmd' : 'xdg-open';
  const args = os === 'win32' ? ['/c', 'start', '', url] : [url];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 64 * 1024) throw new Error('Request body too large.');
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function htmlPage(csrfToken: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Obsidian Semantic Engine Setup</title>
<style>
  :root { color-scheme: light dark; --bg: #0f1115; --card: #181c23; --border: #2a313d; --text: #eef1f6; --muted: #9aa4b2; --accent: #7c5cff; --accent-hover: #6a47f5; --ok: #2ea043; --warn: #d29922; --err: #f85149; }
  @media (prefers-color-scheme: light) { :root { --bg: #f6f7f9; --card: #ffffff; --border: #dcdfe6; --text: #14181f; --muted: #5a6577; --accent: #6246ea; --accent-hover: #4e34d4; --ok: #1a7f37; --warn: #9a6700; --err: #cf222e; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
  main { max-width: 760px; margin: 2rem auto; padding: 0 1.25rem 3rem; }
  h1 { font-size: 1.7rem; margin: 0 0 0.25rem; }
  h2 { font-size: 1.15rem; margin: 0 0 0.65rem; display: flex; align-items: center; gap: 0.5rem; }
  .badge { display: inline-flex; align-items: center; justify-content: center; width: 1.55rem; height: 1.55rem; border-radius: 999px; background: var(--accent); color: #fff; font-size: 0.85rem; font-weight: 700; }
  .sub { color: var(--muted); margin: 0 0 1.5rem; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 1.25rem; margin-bottom: 1rem; }
  label { display: block; font-weight: 600; margin: 0.75rem 0 0.25rem; }
  input[type=text], select, textarea { width: 100%; padding: 0.55rem 0.7rem; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit; }
  textarea { min-height: 64px; resize: vertical; }
  .row { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; margin-top: 0.75rem; }
  button, a.btn { display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem; padding: 0.6rem 1rem; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
  button.primary, a.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover, a.btn.primary:hover { background: var(--accent-hover); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .pill { display: inline-block; padding: 0.2rem 0.6rem; border-radius: 999px; font-size: 0.82rem; font-weight: 600; }
  .pill.ok { background: color-mix(in srgb, var(--ok) 18%, transparent); color: var(--ok); }
  .pill.warn { background: color-mix(in srgb, var(--warn) 18%, transparent); color: var(--warn); }
  .muted { color: var(--muted); font-size: 0.9rem; }
  .err { color: var(--err); font-size: 0.92rem; margin-top: 0.5rem; white-space: pre-wrap; }
  .log { background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 0.75rem; font: 12.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; max-height: 220px; overflow: auto; white-space: pre-wrap; margin-top: 0.75rem; }
  .grid2 { display: grid; grid-template-columns: 1fr auto; gap: 1.25rem; align-items: start; }
  @media (max-width: 640px) { .grid2 { grid-template-columns: 1fr; } }
  .qr { background: #fff; padding: 12px; border-radius: 10px; width: 200px; height: 200px; display: flex; align-items: center; justify-content: center; }
  .qr svg { width: 100%; height: 100%; display: block; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
  .hidden { display: none; }
  .check { display: flex; align-items: center; gap: 0.5rem; font-weight: 500; margin-top: 0.75rem; cursor: pointer; }
  .check input { width: auto; }
</style>
</head>
<body>
<main>
  <h1>Obsidian Semantic Engine Setup</h1>
  <p class="sub">v${APP_VERSION} · Private cloud sync and AI search on your own Cloudflare account. Runs locally on this computer only.</p>

  <section class="card" id="existingCard" style="display:none">
    <h2>Existing deployments on this computer</h2>
    <div class="row">
      <select id="existingSelect" style="flex:1"></select>
      <button id="openExistingBtn">Show pairing &amp; QR code</button>
    </div>
  </section>

  <section class="card">
    <h2><span class="badge">1</span> Sign in to Cloudflare</h2>
    <p id="cfStatus" class="muted">Checking Cloudflare login…</p>
    <p class="muted">Make sure <strong>R2</strong> is enabled in your Cloudflare dashboard (free tier includes 10 GB/month; Cloudflare asks for a card on file to activate R2).</p>
    <div class="row">
      <button id="cfLoginBtn" class="primary">Sign in with Cloudflare</button>
      <button id="cfRefreshBtn">Refresh status</button>
    </div>
    <div id="cfErr" class="err"></div>
  </section>

  <section class="card">
    <h2><span class="badge">2</span> Choose your Obsidian vault</h2>
    <label for="vaultSelect">Obsidian vault on this computer</label>
    <select id="vaultSelect"></select>
    <div id="customVaultWrap" class="hidden">
      <label for="customVaultPath">Custom vault folder path</label>
      <input id="customVaultPath" type="text" placeholder="/Users/you/Documents/My Vault">
    </div>

    <label for="workerName">Private server name (lowercase letters, numbers and hyphens)</label>
    <input id="workerName" type="text" placeholder="my-obsidian-engine" value="my-obsidian-engine">

    <label for="publicUrl">Server HTTPS URL (auto-filled when Cloudflare subdomain is detected)</label>
    <input id="publicUrl" type="text" placeholder="https://my-obsidian-engine.your-subdomain.workers.dev">

    <label for="excluded">Folders to keep local-only (one per line)</label>
    <textarea id="excluded">Private\nTemplates</textarea>

    <label class="check"><input id="enableWrites" type="checkbox"> Allow AI assistants (ChatGPT / Claude) to create and edit notes when I approve it</label>
  </section>

  <section class="card">
    <h2><span class="badge">3</span> Deploy &amp; install plugin</h2>
    <p class="muted">Creates your private R2 storage, D1 search index, OAuth store and Cloudflare Worker, then installs the plugin into your Obsidian vault.</p>
    <div class="row">
      <button id="deployBtn" class="primary">Deploy &amp; Install Plugin</button>
    </div>
    <div id="deployErr" class="err"></div>
    <pre id="deployLog" class="log hidden"></pre>
  </section>

  <section class="card hidden" id="connectCard">
    <h2><span class="badge">4</span> Connect your devices &amp; AI</h2>
    <div class="grid2">
      <div>
        <p><strong>On this computer (Mac / Windows / Linux):</strong></p>
        <p class="muted">Reload Obsidian if it was open, then click below to pair automatically:</p>
        <div class="row">
          <a id="pairLink" class="btn primary" href="#">Open in Obsidian to pair</a>
        </div>
        <hr style="border:0;border-top:1px solid var(--border);margin:1.1rem 0">
        <p><strong>On iPhone / iPad:</strong></p>
        <p class="muted">1. Install <strong>BRAT</strong> in Obsidian and add <span class="mono">krshirkoohi/obsidian-semantic-engine</span> (Latest version).<br>2. Point your iPhone camera at the QR code and tap to open Obsidian.</p>
        <hr style="border:0;border-top:1px solid var(--border);margin:1.1rem 0">
        <p><strong>Connect ChatGPT / Claude (MCP):</strong></p>
        <p class="muted">MCP URL: <span id="mcpUrl" class="mono"></span></p>
        <div class="row">
          <button id="copyMcpBtn">Copy MCP URL</button>
          <button id="copyPassBtn">Copy owner password</button>
          <button id="verifyBtn">Verify live server</button>
        </div>
        <p id="credPath" class="muted" style="margin-top:0.6rem"></p>
        <div id="verifyOut" class="muted" style="margin-top:0.4rem"></div>
      </div>
      <div>
        <div class="qr" id="qrBox" aria-label="iPhone pairing QR code"></div>
        <p class="muted" style="text-align:center;margin-top:0.4rem">Scan on iPhone / iPad</p>
      </div>
    </div>
  </section>
</main>
<script>
const TOKEN = ${JSON.stringify(csrfToken)};
let state = { auth: null, vaults: [], deployments: [], active: null };

async function call(path, method = 'GET', body) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Setup-Token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function slug(name) {
  const s = (name || 'obsidian').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = (/^[a-z]/.test(s) ? s : 'v-' + s).slice(0, 32);
  return base + '-semantic-engine';
}

function updateUrlPreview() {
  const name = document.getElementById('workerName').value.trim().toLowerCase();
  const sub = state.auth?.subdomain;
  if (sub && name) {
    document.getElementById('publicUrl').value = 'https://' + name + '.' + sub + '.workers.dev';
  }
}

async function refresh() {
  const data = await call('/api/state');
  state.auth = data.auth;
  state.vaults = data.vaults;
  state.deployments = data.deployments;

  const cfStatus = document.getElementById('cfStatus');
  if (data.auth.loggedIn) {
    cfStatus.innerHTML = '<span class="pill ok">Signed in</span> ' +
      (data.auth.email || data.auth.accountName || 'Cloudflare account') +
      (data.auth.subdomain ? ' · subdomain: <span class="mono">' + data.auth.subdomain + '.workers.dev</span>' : '');
    document.getElementById('cfLoginBtn').textContent = 'Switch Cloudflare account';
  } else {
    cfStatus.innerHTML = '<span class="pill warn">Not signed in</span> Click below to sign in with your browser.';
    document.getElementById('cfLoginBtn').textContent = 'Sign in with Cloudflare';
  }

  const sel = document.getElementById('vaultSelect');
  sel.innerHTML = '';
  for (const v of data.vaults) {
    const opt = document.createElement('option');
    opt.value = v.path;
    opt.textContent = v.name + ' (' + v.path + ')' + (v.pluginInstalled ? ' — plugin installed' : '');
    sel.appendChild(opt);
  }
  const custom = document.createElement('option');
  custom.value = '__custom__';
  custom.textContent = 'Enter a custom vault folder path…';
  sel.appendChild(custom);
  if (!data.vaults.length) {
    sel.value = '__custom__';
    document.getElementById('customVaultWrap').classList.remove('hidden');
  } else {
    document.getElementById('workerName').value = slug(data.vaults[0].name);
  }
  updateUrlPreview();

  const existingCard = document.getElementById('existingCard');
  const existingSel = document.getElementById('existingSelect');
  if (data.deployments.length) {
    existingCard.style.display = 'block';
    existingSel.innerHTML = '';
    for (const d of data.deployments) {
      const opt = document.createElement('option');
      opt.value = d.workerName;
      opt.textContent = d.workerName + ' (' + d.vaultName + ') — ' + d.publicUrl;
      existingSel.appendChild(opt);
    }
  } else {
    existingCard.style.display = 'none';
  }
}

function showConnect(info) {
  state.active = info;
  document.getElementById('connectCard').classList.remove('hidden');
  document.getElementById('pairLink').href = info.pairingUri;
  document.getElementById('qrBox').innerHTML = info.qrSvg;
  document.getElementById('mcpUrl').textContent = info.mcpUrl;
  document.getElementById('credPath').textContent = 'Private credentials saved locally: ' + info.credentialsPath;
  document.getElementById('connectCard').scrollIntoView({ behavior: 'smooth' });
}

document.getElementById('vaultSelect').addEventListener('change', e => {
  const val = e.target.value;
  document.getElementById('customVaultWrap').classList.toggle('hidden', val !== '__custom__');
  const found = state.vaults.find(v => v.path === val);
  if (found) {
    document.getElementById('workerName').value = slug(found.name);
    updateUrlPreview();
  }
});
document.getElementById('workerName').addEventListener('input', updateUrlPreview);

document.getElementById('cfLoginBtn').addEventListener('click', async () => {
  const btn = document.getElementById('cfLoginBtn');
  document.getElementById('cfErr').textContent = '';
  btn.disabled = true; btn.textContent = 'Waiting for browser sign-in…';
  try { await call('/api/login', 'POST'); await refresh(); }
  catch (e) { document.getElementById('cfErr').textContent = e.message; }
  finally { btn.disabled = false; }
});
document.getElementById('cfRefreshBtn').addEventListener('click', () => void refresh());

document.getElementById('deployBtn').addEventListener('click', async () => {
  const btn = document.getElementById('deployBtn');
  const errEl = document.getElementById('deployErr');
  const logEl = document.getElementById('deployLog');
  errEl.textContent = ''; logEl.classList.remove('hidden'); logEl.textContent = 'Starting deployment…\\n';
  btn.disabled = true; btn.textContent = 'Deploying (about 30–60s)…';
  try {
    const sel = document.getElementById('vaultSelect').value;
    const vaultPath = sel === '__custom__' ? document.getElementById('customVaultPath').value.trim() : sel;
    const found = state.vaults.find(v => v.path === vaultPath);
    const vaultName = found ? found.name : (vaultPath.split(/[\\\\/]/).filter(Boolean).pop() || 'My Vault');
    const result = await call('/api/deploy', 'POST', {
      workerName: document.getElementById('workerName').value.trim(),
      publicUrl: document.getElementById('publicUrl').value.trim(),
      vaultPath,
      vaultName,
      excludedPrefixes: document.getElementById('excluded').value,
      enableWrites: document.getElementById('enableWrites').checked,
    });
    logEl.textContent = (result.logs || []).join('\\n');
    showConnect(result);
    await refresh();
  } catch (e) {
    errEl.textContent = e.message;
  } finally {
    btn.disabled = false; btn.textContent = 'Deploy & Install Plugin';
  }
});

document.getElementById('openExistingBtn').addEventListener('click', async () => {
  const name = document.getElementById('existingSelect').value;
  if (!name) return;
  const info = await call('/api/deployment?name=' + encodeURIComponent(name));
  showConnect(info);
});

document.getElementById('copyMcpBtn').addEventListener('click', async () => {
  if (!state.active) return;
  await navigator.clipboard.writeText(state.active.mcpUrl);
  document.getElementById('copyMcpBtn').textContent = 'Copied!';
  setTimeout(() => document.getElementById('copyMcpBtn').textContent = 'Copy MCP URL', 1500);
});

document.getElementById('copyPassBtn').addEventListener('click', async () => {
  if (!state.active) return;
  await navigator.clipboard.writeText(state.active.ownerConnectionPassword);
  document.getElementById('copyPassBtn').textContent = 'Copied!';
  setTimeout(() => document.getElementById('copyPassBtn').textContent = 'Copy owner password', 1500);
});

document.getElementById('verifyBtn').addEventListener('click', async () => {
  if (!state.active) return;
  const out = document.getElementById('verifyOut');
  out.textContent = 'Checking live server…';
  try {
    const r = await call('/api/verify', 'POST', { workerName: state.active.workerName });
    out.textContent = 'Live check passed: v' + (r.health.version || '?') + ' (' + (r.config.backend || 'r2').toUpperCase() + ').';
  } catch (e) { out.textContent = 'Check failed: ' + e.message; }
});

void refresh();
</script>
</body>
</html>`;
}

export interface WizardOptions {
  port?: number;
  rootDir?: string;
}

export function createWizardServer(options: WizardOptions = {}) {
  const csrfToken = Array.from(randomBytes(24), b => b.toString(16).padStart(2, '0')).join('');
  const server = createServer(async (req, res) => {
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : (options.port || 0);
      const expectedOrigin = `http://127.0.0.1:${port}`;
      const url = new URL(req.url || '/', expectedOrigin);

      if (url.pathname === '/' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(htmlPage(csrfToken));
        return;
      }

      if (!url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Not found.' });
        return;
      }

      if (req.headers['x-setup-token'] !== csrfToken) {
        sendJson(res, 403, { error: 'Invalid setup session token.' });
        return;
      }
      const origin = req.headers.origin;
      if (origin && origin !== expectedOrigin) {
        sendJson(res, 403, { error: 'Cross-origin requests are not allowed.' });
        return;
      }

      if (url.pathname === '/api/state' && req.method === 'GET') {
        const [auth, vaults, deployments] = await Promise.all([
          checkCloudflareAuth(),
          discoverObsidianVaults(),
          listLocalDeployments(options.rootDir),
        ]);
        sendJson(res, 200, { auth, vaults, deployments });
        return;
      }

      if (url.pathname === '/api/login' && req.method === 'POST') {
        await startCloudflareLogin();
        sendJson(res, 200, { ok: true, auth: await checkCloudflareAuth() });
        return;
      }

      if (url.pathname === '/api/deployment' && req.method === 'GET') {
        const name = url.searchParams.get('name') || '';
        const list = await listLocalDeployments(options.rootDir);
        const item = list.find(d => d.workerName === name);
        if (!item) { sendJson(res, 404, { error: 'Deployment not found.' }); return; }
        const creds = await readDeploymentCredentials(name, options.rootDir);
        const pairingUri = buildPairingUri(item.publicUrl, creds.deviceSyncToken);
        sendJson(res, 200, {
          ...item,
          pairingUri,
          qrSvg: renderSVG(pairingUri),
          ownerConnectionPassword: creds.ownerConnectionPassword,
        });
        return;
      }

      if (url.pathname === '/api/deploy' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const logs: string[] = [];
        const deployed = await provisionAndDeploy({
          workerName: String(body.workerName || ''),
          vaultName: String(body.vaultName || 'My Vault'),
          publicUrl: body.publicUrl ? String(body.publicUrl) : undefined,
          enableWrites: Boolean(body.enableWrites),
          excludedPrefixes: typeof body.excludedPrefixes === 'string' ? body.excludedPrefixes : undefined,
          rootDir: options.rootDir,
        }, line => logs.push(line));

        if (body.vaultPath && typeof body.vaultPath === 'string' && body.vaultPath.trim()) {
          logs.push(`Installing Semantic Engine plugin into ${body.vaultPath}...`);
          const installed = await installObsidianPlugin({
            vaultPath: body.vaultPath.trim(),
            serverUrl: deployed.publicUrl,
          });
          logs.push(`Plugin installed at ${installed.pluginDir}`);
        }

        const creds = await readDeploymentCredentials(deployed.workerName, options.rootDir);
        const pairingUri = buildPairingUri(deployed.publicUrl, creds.deviceSyncToken);
        sendJson(res, 200, {
          ...deployed,
          logs,
          pairingUri,
          qrSvg: renderSVG(pairingUri),
          ownerConnectionPassword: creds.ownerConnectionPassword,
        });
        return;
      }

      if (url.pathname === '/api/verify' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const workerName = String(body.workerName || '');
        const creds = await readDeploymentCredentials(workerName, options.rootDir);
        const result = await verifyDeployment(creds.server, creds.deviceSyncToken);
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, { error: 'Not found.' });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Request failed.' });
    }
  });

  return { server, csrfToken };
}

export async function startWizard(port = 0, open = true) {
  const { server } = createWizardServer({ port });
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://127.0.0.1:${actualPort}/`;
  console.log(`Obsidian Semantic Engine Setup Wizard running at ${url}`);
  console.log('Press Ctrl+C to stop when finished.');
  if (open) openBrowser(url);
  return { server, url };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const noOpen = process.argv.includes('--no-open');
  void startWizard(0, !noOpen);
}
