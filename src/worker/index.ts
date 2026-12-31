import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { z } from 'zod';
import { APP_VERSION, attachmentPath, endpoint, HttpError, MAX_ATTACHMENT_BYTES, MAX_NOTE_BYTES, MAX_PUSH_BODY_BYTES } from '../shared';
import { assertNotRateLimited, authorise, rateLimit, secretMatches } from './auth';
import { R2Vault } from './r2';
import { DurableVaultClient, FREE_TIER_SYNC_LIMITS, isTrackedR2Vault } from './vault-client';
import { openVault } from './vault';
import { deleteSchema, handleMcp, requestSync, writeSchema, operationIdSchema } from './mcp';
import { mirrorStatus } from './mirror';
import { searchNotes, searchSchema } from './search';
import { handleSetupRoute, handleSupportDiagnostics, resolveRuntimeEnv } from './setup';
import { isPlaceholderSecret } from '../shared-updates';
import type { Env } from './types';
export { MirrorCoordinator } from './mirror';
export { VaultCoordinator } from './vault-do';
async function routes(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url), path = url.pathname;
  if (path === '/authorize') return authorise(request,env);
  if (path === '/' && request.method === 'GET') return new Response('Obsidian Semantic Engine. Private cloud notes, searchable through authenticated MCP at /mcp. Open /setup to manage devices or sign in. See https://github.com/krshirkoohi/obsidian-semantic-engine for installation and privacy details.', {headers:{'Content-Type':'text/plain; charset=utf-8'}});
  if (!path.startsWith('/api/')) return new Response('Not found',{status:404});
  await assertNotRateLimited(request, env, 'api-auth-fail');
  if (!await secretMatches(request.headers.get('Authorization')?.replace(/^Bearer /,'') || '',env.SYNC_TOKEN)) {
    await rateLimit(request, env, { scope: 'api-auth-fail', limit: 30 });
    throw new HttpError(401,'A valid device sync token is required.');
  }
  if (path === '/api/config' && request.method === 'GET') return Response.json({backend:env.STORAGE_BACKEND || 'github',repository:env.GITHUB_REPOSITORY,branch:env.GITHUB_BRANCH,excluded_prefixes:openVault(env).excluded,vault_name:env.VAULT_NAME,delivery_receipts:env.STORAGE_BACKEND==='r2',attachments:env.STORAGE_BACKEND==='r2',delta_sync:env.STORAGE_BACKEND==='r2' && env.VAULT_ENGINE==='do' && Boolean(env.VAULT),sync_limits:FREE_TIER_SYNC_LIMITS});
  if (path === '/api/sync/delta' && request.method === 'GET') {
    if (env.STORAGE_BACKEND !== 'r2' || !env.VAULT) throw new HttpError(400, 'Delta sync requires R2 and VaultCoordinator.');
    const cursor = z.coerce.number().int().min(0).parse(url.searchParams.get('cursor') ?? '0');
    const limit = z.coerce.number().int().min(1).max(FREE_TIER_SYNC_LIMITS.max_delta_limit).parse(url.searchParams.get('limit') ?? '100');
    const res = await new DurableVaultClient(env).delta(cursor, limit);
    if (res.expired) return Response.json(res, { status: 410 });
    return Response.json(res);
  }
  if (path === '/api/sync/push' && request.method === 'POST') {
    if (env.STORAGE_BACKEND !== 'r2' || !env.VAULT) throw new HttpError(400, 'Delta sync requires R2 and VaultCoordinator.');
    const shaOpt = z.string().regex(/^[a-f0-9]{64}$/);
    const opSchema = z.object({
      op_id: operationIdSchema,
      kind: z.enum(['write', 'append', 'delete', 'restore', 'rename']),
      path: z.string().min(1).max(500),
      old_path: z.string().min(1).max(500).optional(),
      expected_sha: shaOpt.nullable(),
      content: z.string().max(MAX_NOTE_BYTES).optional(),
      revision: shaOpt.optional(),
    });
    const body = z.object({ operations: z.array(opSchema).min(1).max(FREE_TIER_SYNC_LIMITS.max_push_batch) }).parse(await request.json());
    const result = await new DurableVaultClient(env).push(body.operations);
    if (result.results.some((r: { ok?: boolean }) => r.ok)) requestSync(env, ctx);
    return Response.json(result);
  }
  if (path === '/api/sync/snapshot' && request.method === 'GET') {
    if (env.STORAGE_BACKEND !== 'r2' || !env.VAULT) throw new HttpError(400, 'Delta sync requires R2 and VaultCoordinator.');
    const afterPath = url.searchParams.get('after_path') || '';
    const limit = z.coerce.number().int().min(1).max(FREE_TIER_SYNC_LIMITS.max_snapshot_limit).parse(url.searchParams.get('limit') ?? '200');
    const seqParam = url.searchParams.get('snapshot_seq');
    const snapshotSeq = seqParam !== null ? z.coerce.number().int().min(0).parse(seqParam) : undefined;
    return Response.json(await new DurableVaultClient(env).snapshot(afterPath, limit, snapshotSeq));
  }
  if (path === '/api/sync/cursor' && request.method === 'POST') {
    if (env.STORAGE_BACKEND !== 'r2' || !env.VAULT) throw new HttpError(400, 'Delta sync requires R2 and VaultCoordinator.');
    const body = z.object({ device_id: operationIdSchema, ack_seq: z.number().int().min(0) }).parse(await request.json());
    return Response.json(await new DurableVaultClient(env).setCursor(body.device_id, body.ack_seq));
  }
  if (path === '/api/backup/snapshot' && request.method === 'POST') {
    if (env.STORAGE_BACKEND !== 'r2' || !env.VAULT) throw new HttpError(400, 'Backup snapshots require R2 and VaultCoordinator.');
    return Response.json(await new DurableVaultClient(env).exportBackupSnapshot());
  }
  if (path === '/api/backup/rebuild' && request.method === 'POST') {
    if (env.STORAGE_BACKEND !== 'r2' || !env.VAULT) throw new HttpError(400, 'Backup rebuild requires R2 and VaultCoordinator.');
    const body = z.object({ key: z.string().min(1).max(500) }).parse(await request.json());
    // Paths the search mirror holds now, so the rebuild can queue index deletes for
    // any that the snapshot no longer has. Best effort: without them the rebuild
    // still removes every path the coordinator itself knew about.
    let indexedPaths: string[] | undefined;
    try {
      indexedPaths = (await env.DB.prepare('SELECT path FROM notes').all<{ path: string }>()).results.map(r => r.path);
    } catch {
      indexedPaths = undefined;
    }
    const result = await new DurableVaultClient(env).rebuildFromBackupSnapshot(body.key, indexedPaths);
    if (result.rebuilt) requestSync(env, ctx);
    return Response.json(result);
  }
  if (path === '/api/backup/rebuild/status' && request.method === 'GET') {
    if (env.STORAGE_BACKEND !== 'r2' || !env.VAULT) throw new HttpError(400, 'Backup rebuild requires R2 and VaultCoordinator.');
    return Response.json(await new DurableVaultClient(env).rebuildStatus());
  }
  if (path === '/api/backup/rebuild/continue' && request.method === 'POST') {
    if (env.STORAGE_BACKEND !== 'r2' || !env.VAULT) throw new HttpError(400, 'Backup rebuild requires R2 and VaultCoordinator.');
    const result = await new DurableVaultClient(env).continueRebuild();
    if (result.rebuilt) requestSync(env, ctx);
    return Response.json(result);
  }
  if (path === '/api/notes' && request.method === 'GET') return Response.json(await openVault(env).list());
  if (path === '/api/note' && request.method === 'GET') return Response.json(await openVault(env).read(url.searchParams.get('path') || ''));
  if (path === '/api/attachments' && request.method === 'GET') {
    const vault = openVault(env);
    if (!isTrackedR2Vault(vault)) return Response.json({ commit: '', attachments: [], total_bytes: 0 });
    return Response.json(await vault.listAttachments());
  }
  if (path === '/api/attachment' && request.method === 'GET') {
    const vault = openVault(env);
    if (!isTrackedR2Vault(vault)) throw new HttpError(400, 'Attachments require R2 storage.');
    const item = await vault.readAttachment(url.searchParams.get('path') || '');
    return new Response(item.bytes, {
      headers: {
        'Content-Type': item.mime,
        'X-Attachment-Sha': item.sha,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  if (path === '/api/attachment' && request.method === 'PUT') {
    const vault = openVault(env);
    if (!isTrackedR2Vault(vault)) throw new HttpError(400, 'Attachments require R2 storage.');
    const attPath = attachmentPath(url.searchParams.get('path') || '');
    const expectedHeader = request.headers.get('X-Expected-Sha');
    const expectedSha = expectedHeader && expectedHeader.trim() ? expectedHeader.trim() : null;
    const buf = new Uint8Array(await request.arrayBuffer());
    const result = await vault.writeAttachment(attPath, buf, request.headers.get('Content-Type'), expectedSha);
    requestSync(env, ctx);
    return Response.json(result);
  }
  if (path === '/api/attachment' && request.method === 'DELETE') {
    const vault = openVault(env);
    if (!isTrackedR2Vault(vault)) throw new HttpError(400, 'Attachments require R2 storage.');
    const body = z.object({ path: z.string().min(1).max(500), expected_sha: z.string().regex(/^[a-f0-9]{64}$/) }).parse(await request.json());
    const result = await vault.removeAttachment(body.path, body.expected_sha);
    requestSync(env, ctx);
    return Response.json(result);
  }
  if (path === '/api/deliveries' && request.method === 'GET') {
    const vault=openVault(env);
    if (!isTrackedR2Vault(vault)) throw new HttpError(400,'Delivery receipts require R2.');
    const offset=z.coerce.number().int().min(0).parse(url.searchParams.get('offset') || 0);
    const afterSeq=url.searchParams.get('after_seq');
    const after=afterSeq!==null?{seq:z.coerce.number().int().min(0).parse(afterSeq),id:z.string().max(100).parse(url.searchParams.get('after_id') || '')}:undefined;
    return Response.json(await vault.deliveryQueue(offset,50,after));
  }
  if (path === '/api/ack' && request.method === 'POST') {
    const vault=openVault(env);
    if (!isTrackedR2Vault(vault)) throw new HttpError(400,'Delivery receipts require R2.');
    const body=z.object({operation_id:operationIdSchema,device_id:operationIdSchema,sha:z.string().regex(/^[a-f0-9]{64}$/),status:z.enum(['applied','conflict'])}).parse(await request.json());
    return Response.json(await vault.acknowledge(body.operation_id,body.device_id,body.sha,body.status));
  }
  if (path === '/api/history' && request.method === 'GET') {
    const vault = openVault(env);
    if (!isTrackedR2Vault(vault)) throw new HttpError(400,'Use GitHub history for this backend.');
    const limit = z.coerce.number().int().min(1).max(100).parse(url.searchParams.get('limit') ?? '10');
    return Response.json(await vault.history(url.searchParams.get('path') || '', limit));
  }
  if (path === '/api/note' && request.method === 'PUT') {
    const body = writeSchema.parse(await request.json()), result = await openVault(env).write(body.path,body.content,body.expected_sha);
    requestSync(env,ctx); return Response.json(result);
  }
  if (path === '/api/note' && request.method === 'DELETE') {
    const body = deleteSchema.parse(await request.json()), result = await openVault(env).remove(body.path,body.expected_sha);
    requestSync(env,ctx); return Response.json(result);
  }
  if (path === '/api/search' && request.method === 'POST') return Response.json(await searchNotes(env,searchSchema.parse(await request.json())));
  if (path === '/api/status' && request.method === 'GET') return Response.json(await mirrorStatus(env, { live: true }));
  if (path === '/api/index/retry' && request.method === 'POST') {
    // Re-queue notes that exhausted their indexing attempts (dead letters).
    const vault = openVault(env);
    const result = vault instanceof DurableVaultClient ? await vault.retryDeadLetters() : { retried: 0 };
    requestSync(env, ctx);
    return Response.json({ ...result, queued: true }, { status: 202 });
  }
  if (path === '/api/sync' && request.method === 'POST') { requestSync(env,ctx); return Response.json({queued:true},{status:202}); }
  return new Response('Not found',{status:404});
}
export default {
  async fetch(request: Request, rawEnv: Env, ctx: ExecutionContext) {
    let response: Response;
    const url = new URL(request.url);
    try {
      const runtime = await resolveRuntimeEnv(rawEnv);
      const env = runtime.env;

      if (url.pathname === '/health' && request.method === 'GET') {
        if (!runtime.configured) {
          // setup_claim_ready says whether /setup can be sealed (a real SETUP_CLAIM_TOKEN
          // secret exists); the deploy script uses it to replace a missing or placeholder one.
          return Response.json({ service: 'obsidian-semantic-engine', version: APP_VERSION, configured: false, setup_url: url.origin + '/setup', setup_claim_ready: !isPlaceholderSecret(env.SETUP_CLAIM_TOKEN) });
        }
        const origin = endpoint(env.PUBLIC_URL);
        if (url.origin !== origin) throw new HttpError(421, 'Use the configured server origin.');
        return Response.json({ service: 'obsidian-semantic-engine', version: APP_VERSION, configured: true });
      }

      if (url.pathname === '/setup' || url.pathname.startsWith('/setup/')) {
        return await handleSetupRoute(request, runtime, ctx);
      }

      if (!runtime.configured) {
        if (url.pathname === '/' && request.method === 'GET') {
          return new Response(null, { status: 302, headers: { Location: '/setup' } });
        }
        throw new HttpError(503, 'Deployment is not configured. Open /setup to initialise your private vault.');
      }

      const origin = endpoint(env.PUBLIC_URL);
      if (url.origin !== origin) throw new HttpError(421, 'Use the configured server origin.');

      if (url.pathname === '/support/diagnostics' && request.method === 'GET') {
        response = await handleSupportDiagnostics(request, env);
      } else {
        if (request.headers.has('Origin') && request.headers.get('Origin') !== origin && request.headers.get('Origin') !== 'https://chatgpt.com') throw new HttpError(403, 'Origin is not allowed.');
        // Read with an explicit limit, including requests that omit Content-Length.
        if (request.body) {
          // Push batches are built client-side to ~450 KB (PUSH_BATCH_TARGET_BYTES); the cap
          // admits that plus one maximum-size note sent alone in the worst JSON escaping case.
          const maxBody = url.pathname === '/api/attachment' && request.method === 'PUT'
            ? MAX_ATTACHMENT_BYTES
            : url.pathname === '/api/sync/push' && request.method === 'POST'
              ? MAX_PUSH_BODY_BYTES
              : MAX_NOTE_BYTES * 2 + 8192;
          const reader = request.body.getReader(); const parts: Uint8Array[] = []; let size = 0;
          while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > maxBody) { await reader.cancel(); throw new HttpError(413, 'Request is too large.'); } parts.push(value); }
          const body = new Uint8Array(size); let pos = 0; for (const part of parts) { body.set(part, pos); pos += part.length; }
          request = new Request(request, { body });
        }
        if (request.method === 'POST' && ['/authorize', '/oauth/register'].includes(url.pathname)) await rateLimit(request, env);
        if (request.method === 'POST' && url.pathname === '/oauth/token') await rateLimit(request, env, { limit: 40 });
        const scopes = ['notes:read', 'offline_access']; if (env.ENABLE_CHATGPT_WRITES === 'true') scopes.push('notes:write');
        const provider = new OAuthProvider<Env>({
          apiRoute: '/mcp', apiHandler: { fetch: (req, bindings, context) => handleMcp(req, bindings, context, (context as any).auth?.scope || []) },
          defaultHandler: { fetch: routes }, authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token', clientRegistrationEndpoint: '/oauth/register',
          scopesSupported: scopes, resourceMetadata: { resource: origin + '/mcp', authorization_servers: [origin] },
          clientIdMetadataDocumentEnabled: true, clientRegistrationTTL: undefined, accessTokenTTL: 3600, refreshTokenTTL: 2592000,
        });
        response = await provider.fetch(request, env, ctx);
      }
    } catch (e) {
      response = Response.json({ error: e instanceof HttpError ? e.message : e instanceof z.ZodError ? 'Invalid request parameters.' : 'Request failed. Check server configuration and retry.' }, { status: e instanceof HttpError ? e.status : e instanceof z.ZodError || e instanceof SyntaxError ? 400 : 500 });
    }
    const safe=new Response(response.body,response);
    safe.headers.set('Cache-Control','no-store');safe.headers.set('X-Content-Type-Options','nosniff');// Chromium sends Origin: null for form POSTs under no-referrer. Keep
    // consent's same-origin POST usable without leaking a referrer to clients.
    const consentPage = request.method === 'GET' && new URL(request.url).pathname === '/authorize' && safe.headers.get('Content-Type')?.startsWith('text/html');
    safe.headers.set('Referrer-Policy',consentPage ? 'same-origin' : 'no-referrer');safe.headers.set('X-Frame-Options','DENY');
    if (!consentPage) safe.headers.set('Content-Security-Policy',"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    return safe;
  },
  async scheduled(_event: ScheduledController, rawEnv: Env, ctx: ExecutionContext) {
    const runtime = await resolveRuntimeEnv(rawEnv);
    if (!runtime.configured) return;
    requestSync(runtime.env, ctx);
    ctx.waitUntil(runtime.env.DB.prepare('DELETE FROM rate_limits WHERE expires<?').bind(Date.now()).run());
    if (runtime.env.STORAGE_BACKEND === 'r2' && runtime.env.VAULT_ENGINE === 'do' && runtime.env.VAULT) {
      ctx.waitUntil(new DurableVaultClient(runtime.env).runMaintenance().catch(() => console.warn('Daily backup/compaction maintenance skipped.')));
    }
  },
} satisfies ExportedHandler<Env>;
