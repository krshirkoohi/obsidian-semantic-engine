import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'jsonc-parser';
import { endpoint } from '../shared';

const execFileAsync = promisify(execFile);

export interface DiscoveredVault {
  name: string;
  path: string;
  pluginInstalled: boolean;
}

export interface CloudflareAuthStatus {
  loggedIn: boolean;
  email?: string;
  accountName?: string;
  accountId?: string;
  subdomain?: string;
  error?: string;
}

export interface LocalDeploymentSummary {
  workerName: string;
  publicUrl: string;
  vaultName: string;
  mcpUrl: string;
  credentialsPath: string;
  configPath: string;
}

export interface DeploymentCredentials {
  server: string;
  deviceSyncToken: string;
  ownerConnectionPassword: string;
}

export interface ProvisionOptions {
  workerName: string;
  vaultName: string;
  publicUrl?: string;
  enableWrites?: boolean;
  excludedPrefixes?: string;
  rootDir?: string;
}

export interface ProvisionResult extends LocalDeploymentSummary {
  healthOk: boolean;
  authBoundaryOk: boolean;
}

export function projectRoot(): string {
  // Works from both src/installer/core.ts and bundled dist/setup*.mjs
  const here = fileURLToPath(new URL('.', import.meta.url));
  if (existsSync(join(here, 'package.json'))) return here;
  if (existsSync(join(here, '..', 'package.json'))) return resolve(here, '..');
  return resolve(here, '..', '..');
}

export function wranglerCliPath(): string {
  return join(projectRoot(), 'node_modules', 'wrangler', 'bin', 'wrangler.js');
}

export function deploymentsRoot(override?: string): string {
  return override ? resolve(override) : join(homedir(), '.obsidian-semantic-engine');
}

export function validateWorkerName(name: string): string {
  const clean = name.trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,48}$/.test(clean)) {
    throw new Error('Worker name must be 2 to 49 lowercase letters, digits or hyphens, starting with a letter.');
  }
  return clean;
}

export function deploymentDir(workerName: string, rootOverride?: string): string {
  return join(deploymentsRoot(rootOverride), validateWorkerName(workerName));
}

export function buildPairingUri(serverUrl: string, deviceSyncToken: string): string {
  const origin = endpoint(serverUrl);
  const token = deviceSyncToken.trim();
  if (token.length < 32) throw new Error('Device sync token must be at least 32 characters.');
  return `obsidian://semantic-engine-setup?server=${encodeURIComponent(origin)}&token=${encodeURIComponent(token)}`;
}

export function obsidianRegistryPath(): string {
  const os = platform();
  if (os === 'darwin') return join(homedir(), 'Library', 'Application Support', 'obsidian', 'obsidian.json');
  if (os === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'obsidian', 'obsidian.json');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'obsidian', 'obsidian.json');
}

export async function discoverObsidianVaults(registryPath = obsidianRegistryPath()): Promise<DiscoveredVault[]> {
  try {
    const raw = JSON.parse(await readFile(registryPath, 'utf8')) as { vaults?: Record<string, { path?: string }> };
    const entries = Object.values(raw.vaults || {});
    const found: DiscoveredVault[] = [];
    for (const entry of entries) {
      if (!entry?.path || typeof entry.path !== 'string') continue;
      try {
        const info = await stat(entry.path);
        if (!info.isDirectory()) continue;
        const pluginInstalled = existsSync(join(entry.path, '.obsidian', 'plugins', 'semantic-engine', 'manifest.json'));
        found.push({ name: basename(entry.path), path: entry.path, pluginInstalled });
      } catch {
        // Ignore stale vault entries that no longer exist on disk.
      }
    }
    return found.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

async function runWrangler(args: string[], options?: { input?: string; cwd?: string }): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(process.execPath, [wranglerCliPath(), ...args], {
    cwd: options?.cwd || projectRoot(),
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function runWranglerInteractive(args: string[], input?: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [wranglerCliPath(), ...args], {
      cwd: projectRoot(),
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    if (input) {
      child.stdin.write(input);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
    child.on('error', rejectPromise);
    child.on('close', code => {
      if (code === 0) resolvePromise({ stdout, stderr });
      else rejectPromise(new Error((stderr || stdout || `Wrangler ${args[0]} failed (exit ${code}).`).trim()));
    });
  });
}

async function readWranglerOAuthToken(): Promise<string | null> {
  const candidates = [
    join(homedir(), 'Library', 'Preferences', '.wrangler', 'config', 'default.toml'),
    join(homedir(), '.config', '.wrangler', 'config', 'default.toml'),
    join(homedir(), '.wrangler', 'config', 'default.toml'),
  ];
  for (const file of candidates) {
    try {
      const text = await readFile(file, 'utf8');
      const match = text.match(/oauth_token\s*=\s*"([^"]+)"/);
      if (match?.[1]) return match[1];
    } catch {}
  }
  return process.env.CLOUDFLARE_API_TOKEN || null;
}

export async function lookupWorkersSubdomain(accountId: string): Promise<string | undefined> {
  try {
    const token = await readWranglerOAuthToken();
    if (!token) return undefined;
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/subdomain`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return undefined;
    const data = await res.json() as { success?: boolean; result?: { subdomain?: string } };
    return data.success ? data.result?.subdomain : undefined;
  } catch {
    return undefined;
  }
}

export async function checkCloudflareAuth(): Promise<CloudflareAuthStatus> {
  try {
    const { stdout } = await runWrangler(['whoami']);
    if (/not authenticated/i.test(stdout)) return { loggedIn: false };
    const email = stdout.match(/associated with the email\s+([^\s.]+@[^\s]+?)\.?$/im)?.[1];
    const row = stdout.match(/│\s*([^│]+?)\s*│\s*([a-f0-9]{32})\s*│/i);
    const accountName = row?.[1]?.trim();
    const accountId = row?.[2]?.trim();
    if (!accountId) return { loggedIn: false };
    const subdomain = await lookupWorkersSubdomain(accountId);
    return { loggedIn: true, email, accountName, accountId, subdomain };
  } catch (e) {
    return { loggedIn: false, error: e instanceof Error ? e.message : 'Unable to check Cloudflare login.' };
  }
}

export function startCloudflareLogin(): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [wranglerCliPath(), 'login'], {
      cwd: projectRoot(),
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      stdio: 'ignore',
    });
    child.on('error', rejectPromise);
    child.on('close', code => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`Cloudflare login exited with code ${code}.`));
    });
  });
}

export async function listLocalDeployments(rootOverride?: string): Promise<LocalDeploymentSummary[]> {
  const root = deploymentsRoot(rootOverride);
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const results: LocalDeploymentSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const configPath = join(root, entry.name, 'wrangler.deploy.json');
    const credentialsPath = join(root, entry.name, 'credentials.json');
    if (!existsSync(configPath) || !existsSync(credentialsPath)) continue;
    try {
      const cfg = parse(await readFile(configPath, 'utf8')) as { name?: string; vars?: { PUBLIC_URL?: string; VAULT_NAME?: string } };
      if (!cfg?.name || !cfg?.vars?.PUBLIC_URL) continue;
      results.push({
        workerName: cfg.name,
        publicUrl: cfg.vars.PUBLIC_URL,
        vaultName: cfg.vars.VAULT_NAME || 'My Vault',
        mcpUrl: cfg.vars.PUBLIC_URL + '/mcp',
        credentialsPath,
        configPath,
      });
    } catch {}
  }
  return results.sort((a, b) => a.workerName.localeCompare(b.workerName));
}

export async function readDeploymentCredentials(workerName: string, rootOverride?: string): Promise<DeploymentCredentials> {
  const credPath = join(deploymentDir(workerName, rootOverride), 'credentials.json');
  return JSON.parse(await readFile(credPath, 'utf8')) as DeploymentCredentials;
}

export async function installObsidianPlugin(options: {
  vaultPath: string;
  serverUrl: string;
  pluginSourceDir?: string;
}): Promise<{ pluginDir: string; communityPluginsUpdated: boolean }> {
  const vaultPath = resolve(options.vaultPath);
  const info = await stat(vaultPath);
  if (!info.isDirectory()) throw new Error('Selected Obsidian vault path is not a folder.');
  const origin = endpoint(options.serverUrl);

  const sourceDir = options.pluginSourceDir || join(projectRoot(), 'dist', 'obsidian-semantic-engine');
  for (const file of ['main.js', 'manifest.json', 'styles.css']) {
    if (!existsSync(join(sourceDir, file))) {
      throw new Error(`Missing built plugin asset (${file}). Run "npm run build" first.`);
    }
  }

  const obsidianDir = join(vaultPath, '.obsidian');
  const pluginDir = join(obsidianDir, 'plugins', 'semantic-engine');
  await mkdir(pluginDir, { recursive: true });
  for (const file of ['main.js', 'manifest.json', 'styles.css']) {
    await copyFile(join(sourceDir, file), join(pluginDir, file));
  }

  // Write or update non-secret plugin settings (device token stays in per-device storage).
  const dataPath = join(pluginDir, 'data.json');
  let settings: { server: string; enabled: boolean; intervalSeconds: number } = { server: origin, enabled: false, intervalSeconds: 60 };
  if (existsSync(dataPath)) {
    try {
      const existing = JSON.parse(await readFile(dataPath, 'utf8')) as Partial<typeof settings>;
      settings = {
        server: origin,
        enabled: existing.server === origin ? Boolean(existing.enabled) : false,
        intervalSeconds: typeof existing.intervalSeconds === 'number' ? existing.intervalSeconds : 60,
      };
    } catch {}
  }
  await writeFile(dataPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');

  // Ensure semantic-engine is listed in community-plugins.json without disturbing other plugins.
  const communityPath = join(obsidianDir, 'community-plugins.json');
  let plugins: string[] = [];
  if (existsSync(communityPath)) {
    try {
      const parsed = JSON.parse(await readFile(communityPath, 'utf8'));
      if (Array.isArray(parsed)) plugins = parsed.filter((x): x is string => typeof x === 'string');
    } catch {}
  }
  let communityPluginsUpdated = false;
  if (!plugins.includes('semantic-engine')) {
    plugins.push('semantic-engine');
    await writeFile(communityPath, JSON.stringify(plugins, null, 2) + '\n', 'utf8');
    communityPluginsUpdated = true;
  }
  return { pluginDir, communityPluginsUpdated };
}

export async function verifyDeployment(serverUrl: string, deviceSyncToken: string): Promise<{
  health: { version?: string; configured?: boolean };
  config: { backend?: string; excluded_prefixes?: string[]; delivery_receipts?: boolean };
  status: Record<string, unknown>;
}> {
  const origin = endpoint(serverUrl);
  const healthRes = await fetch(origin + '/health');
  if (!healthRes.ok) throw new Error(`Health check failed (${healthRes.status}).`);
  const health = await healthRes.json() as { version?: string; configured?: boolean };

  const headers = { Authorization: `Bearer ${deviceSyncToken}` };
  const configRes = await fetch(origin + '/api/config', { headers });
  if (!configRes.ok) throw new Error(`Authenticated config check failed (${configRes.status}).`);
  const config = await configRes.json() as { backend?: string; excluded_prefixes?: string[]; delivery_receipts?: boolean };

  const statusRes = await fetch(origin + '/api/status', { headers });
  if (!statusRes.ok) throw new Error(`Mirror status check failed (${statusRes.status}).`);
  const status = await statusRes.json() as Record<string, unknown>;

  return { health, config, status };
}

export async function provisionAndDeploy(
  options: ProvisionOptions,
  onLog: (line: string) => void = () => {},
): Promise<ProvisionResult> {
  const workerName = validateWorkerName(options.workerName);
  const vaultName = options.vaultName.trim() || 'My Vault';
  const auth = await checkCloudflareAuth();
  if (!auth.loggedIn) throw new Error('Not signed in to Cloudflare. Sign in first.');

  let origin: string;
  if (options.publicUrl?.trim()) {
    origin = endpoint(options.publicUrl.trim());
  } else if (auth.subdomain) {
    origin = endpoint(`https://${workerName}.${auth.subdomain}.workers.dev`);
  } else {
    throw new Error('Could not detect your workers.dev subdomain. Provide your Worker HTTPS URL (e.g. https://name.your-subdomain.workers.dev).');
  }

  const dir = deploymentDir(workerName, options.rootDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const configPath = join(dir, 'wrangler.deploy.json');
  const credentialsPath = join(dir, 'credentials.json');
  const root = projectRoot();

  let config: Record<string, any>;
  if (existsSync(configPath)) {
    config = parse(await readFile(configPath, 'utf8'));
    onLog(`Reusing existing deployment configuration in ${dir}`);
  } else {
    const base = parse(await readFile(join(root, 'wrangler.r2.jsonc'), 'utf8'));
    config = structuredClone(base);
    config.name = workerName;
    config.main = join(root, 'src', 'worker', 'index.ts');
    config.vars = {
      ...base.vars,
      PUBLIC_URL: origin,
      VAULT_NAME: vaultName,
      EXCLUDED_PREFIXES: options.excludedPrefixes ?? 'Private\nTemplates',
      ENABLE_CHATGPT_WRITES: options.enableWrites ? 'true' : 'false',
      STORAGE_BACKEND: 'r2',
      VAULT_ENGINE: 'do',
      UPDATE_CHANNEL: base.vars?.UPDATE_CHANNEL || 'stable',
    };
    delete config.r2_buckets;
    delete config.d1_databases;
    delete config.kv_namespaces;
    delete config.vectorize;
    await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  }

  const reloadConfig = async () => { config = parse(await readFile(configPath, 'utf8')); };

  if (!config.r2_buckets?.length) {
    onLog(`Creating private R2 bucket (${workerName}-vault)...`);
    await runWrangler(['r2', 'bucket', 'create', `${workerName}-vault`, '--binding', 'VAULT_R2', '--update-config', '--config', configPath]);
    await reloadConfig();
  }
  if (!config.d1_databases?.length) {
    onLog(`Creating D1 search database (${workerName})...`);
    await runWrangler(['d1', 'create', workerName, '--binding', 'DB', '--update-config', '--config', configPath]);
    await reloadConfig();
  }
  if (!config.kv_namespaces?.length) {
    onLog(`Creating OAuth KV namespace (${workerName}-oauth)...`);
    await runWrangler(['kv', 'namespace', 'create', `${workerName}-oauth`, '--binding', 'OAUTH_KV', '--update-config', '--config', configPath]);
    await reloadConfig();
  }
  if (!config.vectorize?.length) {
    onLog(`Creating Vectorize semantic index (${workerName})...`);
    await runWrangler(['vectorize', 'create', workerName, '--dimensions', '384', '--metric', 'cosine', '--binding', 'VECTORIZE', '--update-config', '--config', configPath]);
    await reloadConfig();
  }

  for (const db of config.d1_databases || []) {
    if (db.binding === 'DB') db.migrations_dir = join(root, 'migrations');
  }
  config.vars = {
    ...config.vars,
    PUBLIC_URL: origin,
    VAULT_NAME: vaultName,
    ENABLE_CHATGPT_WRITES: options.enableWrites ? 'true' : 'false',
    STORAGE_BACKEND: 'r2',
    VAULT_ENGINE: config.vars?.VAULT_ENGINE || 'do',
  };
  await writeFile(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });

  onLog('Applying D1 database schema...');
  await runWranglerInteractive(['d1', 'migrations', 'apply', 'DB', '--remote', '--config', configPath], 'y\n');

  let credentials: DeploymentCredentials;
  if (existsSync(credentialsPath)) {
    credentials = JSON.parse(await readFile(credentialsPath, 'utf8'));
  } else {
    const randomHex = (bytes: number) => Array.from(randomBytes(bytes), b => b.toString(16).padStart(2, '0')).join('');
    credentials = {
      server: origin,
      deviceSyncToken: randomHex(32),
      ownerConnectionPassword: randomHex(32),
    };
    await writeFile(credentialsPath, JSON.stringify(credentials, null, 2) + '\n', { mode: 0o600 });
    await chmod(credentialsPath, 0o600);
  }

  const secretsPath = join(dir, 'deploy.secrets.tmp.json');
  await writeFile(secretsPath, JSON.stringify({
    SYNC_TOKEN: credentials.deviceSyncToken,
    OWNER_PASSWORD: credentials.ownerConnectionPassword,
  }), { mode: 0o600 });

  try {
    onLog(`Deploying Cloudflare Worker (${workerName})...`);
    await runWranglerInteractive(['deploy', '--config', configPath, '--secrets-file', secretsPath]);
  } finally {
    await rm(secretsPath, { force: true });
  }

  onLog('Verifying live Worker health and authentication boundary...');
  const healthRes = await fetch(origin + '/health');
  const healthOk = healthRes.ok;
  const lockedRes = await fetch(origin + '/api/notes');
  const authBoundaryOk = lockedRes.status === 401;
  if (!healthOk) throw new Error(`Worker deployed, but ${origin}/health returned ${healthRes.status}.`);
  if (!authBoundaryOk) throw new Error(`Authentication smoke check failed (expected 401, got ${lockedRes.status}).`);

  onLog(`Ready at ${origin}`);
  return {
    workerName,
    publicUrl: origin,
    vaultName,
    mcpUrl: origin + '/mcp',
    credentialsPath,
    configPath,
    healthOk,
    authBoundaryOk,
  };
}
