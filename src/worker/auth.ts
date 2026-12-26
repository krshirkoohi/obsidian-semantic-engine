import { AuthorizationError, CimdFetchError, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { digest, HttpError } from '../shared';
import type { Env } from './types';
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export async function secretMatches(value: string, expected: string): Promise<boolean> {
  if (!expected || expected.length < 32 || value.length > 512) return false;
  const [a,b] = await Promise.all([digest(value), digest(expected)]);
  return constantTimeEqual(a, b);
}
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
function page(details: ConsentDescription, handle: string, writes: boolean, r2: boolean): string {
  const e = escapeHtml;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Semantic Engine</title>
<body><main><h1>Connect your notes</h1><p><strong>${e(details.clientName)}</strong> requests access to this vault.</p>
<p>${details.clientDomain ? 'Client domain: ' + e(details.clientDomain) : 'This client name is self-registered and is not verified.'}</p>
<p>Access returns to <strong>${e(details.redirectHost)}</strong>.</p>${details.redirectIsLoopback ? '<p>This connects an app on your computer. Continue only if you started this connection.</p>' : ''}
<form method="post" action="/authorize"><input type="hidden" name="handle" value="${e(handle)}">
<p><label>Owner connection password<br><input name="password" type="password" required autocomplete="current-password" size="40"></label></p>
<p><label><input type="checkbox" checked disabled> Read and search notes</label></p>
${writes ? '<p><label><input type="checkbox" name="write" value="yes"> Allow note creation, editing and deletion</label></p>' : ''}
<p>The connected AI client receives the notes returned by tools. ${r2 ? "Cloudflare R2 stores note history." : "GitHub stores note history."} Cloudflare stores the search mirror and processes embeddings.</p>
<button name="decision" value="approve">Connect</button> <button name="decision" value="deny" formnovalidate>Cancel</button></form></main></body></html>`;
}
export async function authorise(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === 'GET') {
      const auth = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(auth);
      const consent = await oauth.beginConsent(auth);
      consent.headers.set('Content-Type', 'text/html; charset=utf-8');
      consent.headers.set('Cache-Control', 'no-store');
      // Chromium also applies form-action to redirects after a form POST.
      // Only the SDK-validated client's exact callback origin may receive it.
      const callback = new URL(details.redirectUri);
      consent.headers.set('Content-Security-Policy',
        "default-src 'none'; form-action 'self' " + callback.origin + "; frame-ancestors 'none'; base-uri 'none'");
      return new Response(page(details, consent.handle, env.ENABLE_CHATGPT_WRITES === 'true', env.STORAGE_BACKEND === 'r2'), { headers: consent.headers });
    }
    if (request.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (request.headers.get('Origin') !== env.PUBLIC_URL) throw new HttpError(403, 'Invalid form origin.');
    const form = await request.formData(), handle = String(form.get('handle') || '');
    if (form.get('decision') !== 'approve') {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    // Generated owner passwords have no surrounding whitespace. Tolerate a
    // newline copied from the private installation file, not internal changes.
    const password = String(form.get('password') || '');
    const candidate = env.OWNER_PASSWORD === env.OWNER_PASSWORD.trim() ? password.trim() : password;
    if (!await secretMatches(candidate, env.OWNER_PASSWORD)) throw new HttpError(401, 'Incorrect connection password.');
    const scopes = ['notes:read', 'offline_access'];
    if (form.get('write') === 'yes' && env.ENABLE_CHATGPT_WRITES === 'true') scopes.push('notes:write');
    const approved = await oauth.approveConsent(request, handle, { scope: scopes });
    const { redirectTo } = await oauth.completeAuthorization({ request: approved.request, userId: 'vault-owner', metadata: { label: 'Semantic Engine' }, scope: approved.request.scope, props: { userId: 'vault-owner' } });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    if (e instanceof AuthorizationError) {
      // Never disclose handles, cookies, credentials, or raw SDK messages.
      const message = e.message;
      const error = message.includes('not started in this browser') || message.includes('different browser session')
        ? 'The browser consent cookie is missing or does not match. Start the connection again in the same browser.'
        : message.includes('expired or was already used')
          ? 'The consent session expired or was already used. Start the connection again.'
          : 'The connection request is invalid. Start the connection again.';
      return Response.json({ error }, { status: 400 });
    }
    if (e instanceof CimdFetchError) return Response.json({ error: 'The OAuth client metadata could not be verified. Start the connection again.' }, { status: 400 });
    throw e;
  }
}
const localRateCache = new Map<string, { bucket: number; count: number; blocked: boolean }>();

function rateBucket(nowMs = Date.now()) {
  return Math.floor(nowMs / 60000);
}

async function rateKey(request: Request, env: Env, scope: string, bucket: number) {
  return digest(`${env.OWNER_PASSWORD || 'unconfigured'}:${request.headers.get('CF-Connecting-IP') || 'unknown'}:${scope}:${bucket}`);
}

export async function assertNotRateLimited(request: Request, env: Env, scope?: string) {
  const bucket = rateBucket();
  const key = await rateKey(request, env, scope || new URL(request.url).pathname, bucket);
  const cached = localRateCache.get(key);
  if (cached && cached.bucket === bucket && cached.blocked) {
    throw new HttpError(429, 'Too many connection attempts. Retry in one minute.');
  }
}

export async function rateLimit(request: Request, env: Env, options?: { scope?: string; limit?: number }) {
  const maxAttempts = options?.limit ?? 20;
  const bucket = rateBucket();
  const key = await rateKey(request, env, options?.scope || new URL(request.url).pathname, bucket);
  const cached = localRateCache.get(key);
  if (cached && cached.bucket === bucket && cached.blocked) {
    // Reject repeat flood traffic in memory so blocked callers cannot exhaust D1 daily writes.
    throw new HttpError(429, 'Too many connection attempts. Retry in one minute.');
  }
  if (localRateCache.size > 1024) {
    for (const [k, v] of localRateCache) {
      if (v.bucket !== bucket) localRateCache.delete(k);
    }
    if (localRateCache.size > 1024) localRateCache.clear();
  }
  const localCount = (cached && cached.bucket === bucket ? cached.count : 0) + 1;
  let count = localCount;
  try {
    const row = await env.DB.prepare('INSERT INTO rate_limits(key,count,expires) VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count').bind(key, (bucket + 2) * 60000).first<{ count: number }>();
    count = Math.max(localCount, row?.count || 0);
  } catch {
    // If D1 is temporarily unavailable or quota-limited, fall back to the isolate counter rather than failing open.
  }
  const blocked = count > maxAttempts;
  localRateCache.set(key, { bucket, count, blocked });
  if (blocked) throw new HttpError(429, 'Too many connection attempts. Retry in one minute.');
}

export interface OAuthGrantSummary {
  id: string;
  client_id: string;
  scope: string[];
  created_at: string | null;
  expires_at: string | null;
}

const VALID_GRANT_ID = /^[a-zA-Z0-9_-]{8,128}$/;

async function listKvKeysByPrefix(kv: KVNamespace, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await kv.list({ prefix, ...(cursor ? { cursor } : {}) });
    for (const entry of result.keys) keys.push(entry.name);
    if (result.list_complete || !result.cursor) break;
    cursor = result.cursor;
  }
  return keys;
}

export async function listOAuthGrants(env: Env, userId = 'vault-owner'): Promise<OAuthGrantSummary[]> {
  const prefix = `grant:${userId}:`;
  const names = (await listKvKeysByPrefix(env.OAUTH_KV, prefix)).filter(n => !n.slice(prefix.length).includes(':'));
  const grants = await Promise.all(names.map(async name => {
    const data = await env.OAUTH_KV.get(name, { type: 'json' }) as {
      id?: string;
      clientId?: string;
      scope?: string[];
      createdAt?: number;
      expiresAt?: number;
    } | null;
    if (!data?.id) return null;
    return {
      id: data.id,
      client_id: data.clientId || 'unknown',
      scope: Array.isArray(data.scope) ? data.scope : [],
      created_at: typeof data.createdAt === 'number' ? new Date(data.createdAt * 1000).toISOString() : null,
      expires_at: typeof data.expiresAt === 'number' ? new Date(data.expiresAt * 1000).toISOString() : null,
    } satisfies OAuthGrantSummary;
  }));
  return grants.filter((g): g is OAuthGrantSummary => g !== null);
}

export async function revokeOAuthGrant(env: Env, grantId: string, userId = 'vault-owner'): Promise<{ revoked_grants: number; revoked_tokens: number }> {
  if (!VALID_GRANT_ID.test(grantId)) throw new HttpError(400, 'Invalid OAuth grant ID.');
  const grantKey = `grant:${userId}:${grantId}`;
  const tokenKeys = await listKvKeysByPrefix(env.OAUTH_KV, `token:${userId}:${grantId}:`);
  await Promise.all(tokenKeys.map(k => env.OAUTH_KV.delete(k)));
  const existed = (await env.OAUTH_KV.get(grantKey)) !== null;
  await env.OAUTH_KV.delete(grantKey);
  return { revoked_grants: existed ? 1 : 0, revoked_tokens: tokenKeys.length };
}

export async function revokeAllOAuthGrants(env: Env): Promise<{ revoked_grants: number; revoked_tokens: number }> {
  // Strictly delete OAuth token and grant prefixes; preserve setup:sealed-config, setup:session:* and setup:support-mode.
  const tokenKeys = await listKvKeysByPrefix(env.OAUTH_KV, 'token:');
  await Promise.all(tokenKeys.map(k => env.OAUTH_KV.delete(k)));
  const grantKeys = await listKvKeysByPrefix(env.OAUTH_KV, 'grant:');
  await Promise.all(grantKeys.map(k => env.OAUTH_KV.delete(k)));
  return { revoked_grants: grantKeys.length, revoked_tokens: tokenKeys.length };
}
