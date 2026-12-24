import { beforeAll,afterAll,describe,it,expect } from 'vitest';
import { createHash,randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { harness,ORIGIN,PASSWORD,SYNC_TOKEN,hash } from './helpers';
let h:Awaited<ReturnType<typeof harness>>;
async function authorisation(write=false, readScope="notes:read offline_access", password=PASSWORD){
  const registration=await h.call('/oauth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_name:'Integration test client',redirect_uris:['https://client.example/callback'],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'})});
  expect(registration.status).toBe(201);
  const client=await registration.json() as any;
  const verifier=Array.from(randomBytes(48),b=>b.toString(16).padStart(2,'0')).join(''),challenge=createHash('sha256').update(verifier).digest('base64url');
  const query=new URLSearchParams({client_id:client.client_id,redirect_uri:'https://client.example/callback',response_type:'code',scope:write?'notes:read notes:write offline_access':readScope,code_challenge:challenge,code_challenge_method:'S256',resource:ORIGIN+'/mcp',state:'state-123'});
  const consent=await h.call('/authorize?'+query),html=await consent.text();
  expect(consent.status).toBe(200);
  expect(consent.headers.get('Referrer-Policy')).toBe('same-origin');
  expect(consent.headers.get('Content-Security-Policy')).toContain("form-action 'self' https://client.example;");
  expect(html).toContain('<form method="post" action="/authorize">');
  const handle=html.match(/name="handle" value="([^"]+)"/)?.[1];expect(handle).toBeTruthy();
  const cookie=consent.headers.getSetCookie().map(s=>s.split(';')[0]).join('; ');
  const form=new URLSearchParams({handle:handle!,decision:'approve',password,...(write?{write:'yes'}:{})});
  const approved=await h.call('/authorize',{method:'POST',headers:{Origin:ORIGIN,Cookie:cookie,'Content-Type':'application/x-www-form-urlencoded'},body:form.toString(),redirect:'manual'});
  expect(approved.status).toBe(302);
  const redirect=new URL(approved.headers.get('Location')!);expect(redirect.searchParams.get('state')).toBe('state-123');
  const tokenBody=new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,redirect_uri:'https://client.example/callback',code:redirect.searchParams.get('code')!,code_verifier:verifier,resource:ORIGIN+'/mcp'});
  return {client,tokenBody,cookie,handle:handle!,form};
}
async function token(write=false, readScope="notes:read offline_access",password=PASSWORD){
  const auth=await authorisation(write,readScope,password);
  const res=await h.call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:auth.tokenBody.toString()});
  expect(res.status).toBe(200);return {...auth,...await res.json() as any};
}
async function rpc(access:string,method:string,params:any={}){
  const response=await h.call('/mcp',{method:'POST',headers:{Authorization:`Bearer ${access}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  return {response,body:await response.json() as any};
}
describe('Cloudflare workerd, D1, KV, OAuth and MCP integration',()=>{
  beforeAll(async()=>{
    h=await harness();
    h.update('Days/2026-10-04.md','---\ntags: [food]\ndate: 2026-10-04\n---\n# Supper\nWe ate lemon chicken for supper. [[People/Example Person]]');
    h.update('People/Example Person.md','---\naliases: [K]\n---\n# Example Person\nFirst installation test.');
    h.update('Private/Secret.md','Never expose this private folder.');
    h.update('.obsidian/token.md','Never expose application settings.');
  });
  afterAll(async()=>{await h?.close();});
  it('fails closed on every private entry point and rejects query-string keys',async()=>{
    for(const path of ['/api/notes','/api/status','/api/note?path=People/Example Person.md','/mcp','/mcp?apiKey='+SYNC_TOKEN]){const r=await h.call(path);expect(r.status,path).toBe(401);expect(await r.text()).not.toContain('lemon chicken');}
    expect((await h.call('/sse')).status).toBe(404);expect((await h.call('/messages')).status).toBe(404);
    expect((await h.call('/mcp',{headers:{Authorization:`Bearer ${SYNC_TOKEN}`}})).status).toBe(401);
  });
  it('publishes correct OAuth discovery and challenges',async()=>{
    const response=await h.call('/mcp');expect(response.headers.get('WWW-Authenticate')).toContain('oauth-protected-resource');expect(response.headers.get('WWW-Authenticate')).not.toContain('scope=');
    const metadataUrl=response.headers.get('WWW-Authenticate')!.match(/resource_metadata="([^"]+)"/)![1];
    const protectedResource=await (await h.call(new URL(metadataUrl).pathname)).json() as any;expect(protectedResource.resource).toBe(ORIGIN+'/mcp');expect(protectedResource.scopes_supported).toBeUndefined();
    const metadata=await (await h.call('/.well-known/oauth-authorization-server')).json() as any;expect(metadata.code_challenge_methods_supported).toContain('S256');expect(metadata.client_id_metadata_document_supported).toBe(true);expect(metadata.scopes_supported).toEqual(['notes:read','offline_access','notes:write']);
  });
  it('indexes only eligible Markdown and resolves graph links',async()=>{
    const result=await h.sync();expect(result.complete).toBe(true);expect(result.indexed_notes).toBe(2);
    const rows=await h.db.prepare('SELECT path FROM notes').all();expect(rows.results).toHaveLength(2);
    const links=await h.db.prepare('SELECT source,target FROM links').all();expect(links.results).toContainEqual({source:'Days/2026-10-04.md',target:'People/Example Person.md'});
    const second=await h.sync();expect(second.processed).toBe(0);
  });
  it('performs hybrid retrieval with citations, date and tag filters',async()=>{
    const response=await h.api('/api/search','POST',{query:'evening meal',tag:'FOOD',date_from:'2026-10-01',date_to:'2026-10-31'}),data=await response.json() as any;
    expect(response.status).toBe(200);expect(data.results[0].id).toBe('Days/2026-10-04.md');expect(data.results[0].matched_by).toContain('semantic');expect(data.results[0].url).toContain('/blob/');expect(data.results[0].obsidian_url).toContain('obsidian://open');
    const prefixRes=await h.api('/api/search','POST',{query:'chick'}),prefixData=await prefixRes.json() as any;
    expect(prefixData.results[0].id).toBe('Days/2026-10-04.md');expect(prefixData.results[0].matched_by).toContain('keyword');
    const invalid=await h.api('/api/search','POST',{query:'food',date_from:'2026-02-30'});expect(invalid.status).toBe(400);
  });
  it('uses lexical fallback during an embedding outage and reports it',async()=>{
    await (h.bindings.AI as any).setFailure(true);
    const data=await (await h.api('/api/search','POST',{query:'lemon chicken'})).json() as any;
    expect(data.semantic).toBe('unavailable');expect(data.results[0].text).toContain('lemon chicken');
    await (h.bindings.AI as any).setFailure(false);
  });
  it('refuses public repositories, truncated inventories, symlinks and excluded paths',async()=>{
    h.private(false);expect((await h.api('/api/notes')).status).toBe(403);h.private(true);
    h.truncate(true);expect((await h.api('/api/notes')).status).toBe(413);h.truncate(false);
    expect((await h.api('/api/note?path=Link.md')).status).toBe(404);
    for(const path of ['Private/Secret.md','.obsidian/token.md','../token.md'])expect((await h.api('/api/note?path='+encodeURIComponent(path))).status).toBeGreaterThanOrEqual(400);
  });
  it('completes OAuth PKCE, scopes the token and rejects reused codes',async()=>{
    const read=await token();expect(read.access_token).toBeTruthy();expect(read.refresh_token).toBeTruthy();
    const listed=await rpc(read.access_token,'tools/list');expect(listed.response.status).toBe(200);expect(listed.body.result.tools.map((t:any)=>t.name)).not.toContain('write_note');
    const attempt=await rpc(read.access_token,'tools/call',{name:'write_note',arguments:{path:'oops.md',content:'oops',expected_sha:null}});expect(attempt.body.error||attempt.body.result?.isError).toBeTruthy();expect(h.notes.has('oops.md')).toBe(false);
    const unauthorised=await h.api('/api/note','PUT',{path:'a.md',content:'x'});expect(unauthorised.status).toBe(400);
    const replay=await h.call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:read.tokenBody.toString()});expect(replay.status).toBe(400);
    expect((await rpc(read.access_token,'tools/list')).response.status).toBe(401);
  });
  it('works with the exact ChatGPT read-only scope and status tool',async()=>{
    const read=await token(false,'notes:read',PASSWORD+'\n');
    const listed=await rpc(read.access_token,'tools/list');
    expect(listed.body.result.tools.map((t:any)=>t.name)).toContain('sync_status');
    expect(listed.body.result.tools.map((t:any)=>t.name)).not.toContain('write_note');
    const status=await rpc(read.access_token,'tools/call',{name:'sync_status',arguments:{}});
    expect(status.response.status).toBe(200);
    expect(status.body.result.isError).not.toBe(true);
  });
  it('rejects a wrong PKCE verifier and browserless consent replay',async()=>{
    const auth=await authorisation();auth.tokenBody.set('code_verifier','wrong'.repeat(12));
    const bad=await h.call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:auth.tokenBody.toString()});expect(bad.status).toBe(400);
    const csrf=await h.call('/authorize',{method:'POST',headers:{Origin:ORIGIN,'Content-Type':'application/x-www-form-urlencoded'},body:auth.form.toString()});expect(csrf.status).toBe(400);
    const wrongOrigin=await h.call('/authorize',{method:'POST',headers:{Origin:'https://evil.example','Content-Type':'application/x-www-form-urlencoded'},body:auth.form.toString()});expect(wrongOrigin.status).toBe(403);
    const nullOrigin=await h.call('/authorize',{method:'POST',headers:{Origin:'null',Cookie:auth.cookie,'Content-Type':'application/x-www-form-urlencoded'},body:auth.form.toString()});expect(nullOrigin.status).toBe(403);
  });
  it('connects using the official MCP client and retrieves source notes',async()=>{
    const read=await token();const client=new Client({name:'integration',version:'1.0.0'});
    const transport=new StreamableHTTPClientTransport(new URL(ORIGIN+'/mcp'),{requestInit:{headers:{Authorization:`Bearer ${read.access_token}`}},fetch:((input:any,init:any)=>h.mf.dispatchFetch(input.toString(),init)) as any});
    await client.connect(transport);
    const tools=await client.listTools();expect(tools.tools.some(t=>t.name==='search')).toBe(true);
    const result=await client.callTool({name:'search',arguments:{query:'lemon chicken'}});expect(result.isError).not.toBe(true);
    const fetched=await client.callTool({name:'fetch',arguments:{id:'Days/2026-10-04.md'}});expect((fetched.content as any)[0].text).toContain('lemon chicken');
    await client.close();
  });
  it('writes with OAuth consent, rejects stale revisions and deletes safely',async()=>{
    const write=await token(true);
    const created=await rpc(write.access_token,'tools/call',{name:'write_note',arguments:{path:'Test.md',content:'# Test\nCreated through MCP',expected_sha:null}});expect(created.body.result?.isError).not.toBe(true);expect(h.notes.get('Test.md')).toContain('Created through MCP');
    const sha=hash(h.notes.get('Test.md')!);h.update('Test.md','newer device edit');
    const conflict=await rpc(write.access_token,'tools/call',{name:'write_note',arguments:{path:'Test.md',content:'overwrite',expected_sha:sha}});expect(conflict.body.result.isError).toBe(true);expect(h.notes.get('Test.md')).toBe('newer device edit');
    const removed=await rpc(write.access_token,'tools/call',{name:'delete_note',arguments:{path:'Test.md',expected_sha:hash('newer device edit')}});expect(removed.body.result?.isError).not.toBe(true);expect(h.notes.has('Test.md')).toBe(false);
  });
  it('hides superseded revisions on index failure and recovers',async()=>{
    h.update('People/Example Person.md','---\ntags: [\n---\nBad frontmatter');
    const report=await h.sync();expect(report.complete).toBe(false);
    const active=await h.db.prepare('SELECT active FROM notes WHERE path=?').bind('People/Example Person.md').first<any>();expect(active.active).toBe(0);
    h.update('People/Example Person.md','# Example Person\nRecovered note.');expect((await h.sync()).complete).toBe(true);
    const errors=await h.db.prepare('SELECT * FROM index_errors').all();expect(errors.results).toEqual([]);
  });
  it('removes deleted notes and stale vectors from search results',async()=>{
    h.notes.delete('Days/2026-10-04.md');await h.sync();
    const data=await (await h.api('/api/search','POST',{query:'lemon chicken'})).json() as any;
    expect(data.results.some((r:any)=>r.id==='Days/2026-10-04.md')).toBe(false);
  });
  it('rejects filenames that collide across desktop and mobile filesystems',async()=>{
    h.update('Case.md','one');h.update('case.md','two');
    try {expect((await h.api('/api/notes')).status).toBe(409);}finally{h.notes.delete('Case.md');h.notes.delete('case.md');}
  });
  it('processes multiple batches without a malformed note starving the queue',async()=>{
    h.update('000-bad.md','---\ninvalid: [\n---\ntext');
    for(let i=0;i<20;i++)h.update(`Batch/note-${String(i).padStart(2,'0')}.md`,`# Batch ${i}\nDistinct test sentence ${i}`);
    let report:any;for(let i=0;i<4;i++)report=await h.sync();
    expect(report.remaining).toBe(1);expect(report.continue).toBe(false);
    expect((await h.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE active=1 AND path LIKE 'Batch/%'").first<any>()).n).toBe(20);
    h.notes.delete('000-bad.md');expect((await h.sync()).complete).toBe(true);
    expect((await h.db.prepare('SELECT * FROM index_errors').all()).results).toEqual([]);
  });
  it('serialises simultaneous refresh requests',async()=>{
    h.update('Concurrent.md','# Concurrent\nA new note.');
    const reports=await Promise.all([h.sync(),h.sync()]);expect(reports.reduce((n:number,r:any)=>n+r.processed,0)).toBe(1);
    expect((await h.db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE path='Concurrent.md'").first<any>()).n).toBe(1);
  });
  it('rejects an OAuth token exchange for the wrong resource',async()=>{
    const auth=await authorisation();auth.tokenBody.set('resource','https://different.example/mcp');
    const response=await h.call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:auth.tokenBody.toString()});expect(response.status).toBe(400);
  });
  it('refreshes an OAuth connection and keeps its read scope',async()=>{
    const initial=await token();
    const body=new URLSearchParams({grant_type:'refresh_token',refresh_token:initial.refresh_token,client_id:initial.client.client_id,resource:ORIGIN+'/mcp'});
    const response=await h.call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:body.toString()});expect(response.status).toBe(200);
    const refreshed=await response.json() as any;const tools=await rpc(refreshed.access_token,'tools/list');expect(tools.response.status).toBe(200);expect(tools.body.result.tools.some((t:any)=>t.name==='write_note')).toBe(false);
  });
  it('rate-limits repeated registration attempts',async()=>{
    let response:any;for(let i=0;i<21;i++)response=await h.call('/oauth/register',{method:'POST',headers:{'Content-Type':'application/json','CF-Connecting-IP':'203.0.113.23'},body:'{}'});
    expect(response.status).toBe(429);
  });
  it('rejects hostile origins, oversized requests and unconfigured hosts',async()=>{
    expect((await h.call('/api/notes',{headers:{Origin:'https://evil.example',Authorization:`Bearer ${SYNC_TOKEN}`}})).status).toBe(403);
    expect((await h.call('/api/search',{method:'POST',body:'x'.repeat(540000)})).status).toBe(413);
    expect((await h.mf.dispatchFetch('https://wrong.example/mcp')).status).toBe(421);
  });
});

describe('R2 vault with real local R2, OAuth, sync and indexing',()=>{
  beforeAll(async()=>{h=await harness('r2');});
  afterAll(async()=>{await h?.close();});
  it('starts empty, protects history, and publishes only one concurrent create',async()=>{
    expect((await h.call('/api/history?path=Test.md')).status).toBe(401);
    expect((await (await h.api('/api/notes')).json() as any).notes).toEqual([]);
    const writes=await Promise.all(['first','second'].map(content=>h.api('/api/note','PUT',{path:'Test.md',content,expected_sha:null})));
    expect(writes.map(r=>r.status).sort()).toEqual([200,409]);
    const note=await (await h.api('/api/note?path=Test.md')).json() as any;
    const history=await (await h.api('/api/history?path=Test.md')).json() as any;
    expect(history.versions).toHaveLength(1);expect(history.versions[0].content).toBe(note.content);
  });
  it('rejects stale writes and retains committed edits, deletions and restorations',async()=>{
    const previous=await (await h.api('/api/note?path=Test.md')).json() as any;
    const edits=await Promise.all(['cloud one','cloud two'].map(content=>h.api('/api/note','PUT',{path:'Test.md',content,expected_sha:previous.sha})));
    expect(edits.map(r=>r.status).sort()).toEqual([200,409]);
    const note=await (await h.api('/api/note?path=Test.md')).json() as any;
    expect((await h.api('/api/note','DELETE',{path:'Test.md',expected_sha:previous.sha})).status).toBe(409);
    expect((await h.api('/api/note','DELETE',{path:'Test.md',expected_sha:note.sha})).status).toBe(200);
    expect((await h.api('/api/note?path=Test.md')).status).toBe(404);
    const history=await (await h.api('/api/history?path=Test.md')).json() as any;
    expect(history.versions.map((v:any)=>v.content)).toEqual([null,note.content,previous.content]);
    expect((await h.api('/api/note','PUT',{path:'Test.md',content:previous.content,expected_sha:null})).status).toBe(200);
    const restored=await (await h.api('/api/note?path=Test.md')).json() as any;
    expect(restored.content).toBe(previous.content);expect(restored.sha).not.toBe(previous.sha);
    expect((await h.api('/api/note','PUT',{path:'test.md',content:'collision',expected_sha:null})).status).toBe(409);
    expect((await h.api('/api/note','PUT',{path:'Private/Secret.md',content:'hidden',expected_sha:null})).status).toBe(403);
    expect((await h.api('/api/history?path=Private/Secret.md')).status).toBe(403);
  });
  it('shares device notes across independent authenticated MCP clients and indexes edits',async()=>{
    const created=await h.api('/api/note','PUT',{path:'Ideas.md',content:'# Ideas\nUnique lemon chicken experiment. [[Test]]',expected_sha:null});
    expect(created.status).toBe(200);
    expect((await h.sync()).complete).toBe(true);
    const reader=await token(),writer=await token(true);
    const found=await rpc(reader.access_token,'tools/call',{name:'search',arguments:{query:'lemon chicken'}});
    expect(found.body.result.content[0].text).toContain('Ideas.md');
    expect(found.body.result.content[0].text).toContain('obsidian://open');
    const {sha}=await created.json() as any;
    const edit=await rpc(writer.access_token,'tools/call',{name:'write_note',arguments:{path:'Ideas.md',content:'# Updated\nPurple telescope. [[Test]]',expected_sha:sha}});
    expect(edit.body.result.isError).not.toBe(true);
    const read=await rpc(reader.access_token,'tools/call',{name:'get_note',arguments:{path:'Ideas.md'}});
    expect(read.body.result.content[0].text).toContain('Purple telescope');
    expect((await h.sync()).complete).toBe(true);
    const result=await (await h.api('/api/search','POST',{query:'Purple telescope'})).json() as any;
    expect(result.results.find((r:any)=>r.id==='Ideas.md').text).toContain('Purple telescope');
  });
  it('exposes tracked writes only with write consent, replays and reports index/delivery status',async()=>{
    const reader=await token(),writer=await token(true);
    const tools=await rpc(reader.access_token,'tools/list');
    const readNames=tools.body.result.tools.map((t:any)=>t.name);
    expect(readNames).toEqual(['search','fetch','get_note','list_notes','get_context','sync_status']);
    const listed=await rpc(writer.access_token,'tools/list');
    const writeNames=listed.body.result.tools.map((t:any)=>t.name);
    expect(writeNames).toEqual(['search','fetch','get_note','list_notes','get_context','sync_status','write_note','append_note','delete_note','restore_revision','list_note_revisions','get_note_revision','get_write_status']);
    // Write consent upgrades a minimal scope request and persists across refresh_token renewal.
    const reg2=await (await h.call('/oauth/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_name:'Refresh write client',redirect_uris:['https://client.example/callback'],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'})})).json() as any;
    const verifier2=Array.from(randomBytes(48),b=>b.toString(16).padStart(2,'0')).join(''),challenge2=createHash('sha256').update(verifier2).digest('base64url');
    const consent2=await h.call('/authorize?'+new URLSearchParams({client_id:reg2.client_id,redirect_uri:'https://client.example/callback',response_type:'code',scope:'notes:read',code_challenge:challenge2,code_challenge_method:'S256',resource:ORIGIN+'/mcp',state:'s2'}));
    const html2=await consent2.text(),handle2=html2.match(/name="handle" value="([^"]+)"/)![1],cookie2=consent2.headers.getSetCookie().map(s=>s.split(';')[0]).join('; ');
    const approved2=await h.call('/authorize',{method:'POST',headers:{Origin:ORIGIN,Cookie:cookie2,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({handle:handle2,decision:'approve',password:PASSWORD,write:'yes'}).toString(),redirect:'manual'});
    const code2=new URL(approved2.headers.get('Location')!).searchParams.get('code')!;
    const tok2=await (await h.call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:reg2.client_id,redirect_uri:'https://client.example/callback',code:code2,code_verifier:verifier2,resource:ORIGIN+'/mcp'}).toString()})).json() as any;
    expect((await rpc(tok2.access_token,'tools/list')).body.result.tools).toHaveLength(13);
    const refreshed2=await (await h.call('/oauth/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:tok2.refresh_token,client_id:reg2.client_id,resource:ORIGIN+'/mcp'}).toString()})).json() as any;
    expect((await rpc(refreshed2.access_token,'tools/list')).body.result.tools).toHaveLength(13);
    const call=async(name:string,args:any)=>{
      const r=await rpc(writer.access_token,'tools/call',{name,arguments:args});
      expect(r.body.result.isError).not.toBe(true);
      return JSON.parse(r.body.result.content[0].text);
    };
    const created=await call('write_note',{path:'Tracked.md',content:'base',expected_sha:null,operation_id:'tracked-create-00001'});
    const args={path:'Tracked.md',content:'\nnew text',expected_sha:created.sha,operation_id:'tracked-append-00001'};
    const edited=await call('append_note',args);
    expect((await call('append_note',args)).sha).toBe(edited.sha);
    expect((await call('get_write_status',{operation_id:args.operation_id})).delivery).toBe('pending');
    await h.sync();
    expect((await call('get_write_status',{operation_id:args.operation_id})).index_state).toBe('indexed');
    expect((await call('list_note_revisions',{path:'Tracked.md'})).versions).toHaveLength(2);
    const rev1=await call('get_note_revision',{path:'Tracked.md',revision:created.sha});
    expect(rev1.text).toBe('base');expect(rev1.deleted).toBe(false);
    const crossPath=await rpc(writer.access_token,'tools/call',{name:'get_note_revision',arguments:{path:'Ideas.md',revision:created.sha}});
    expect(crossPath.body.result.isError).toBe(true);
    const deleted=await call('delete_note',{path:'Tracked.md',expected_sha:edited.sha,operation_id:'tracked-delete-00001'});
    expect(deleted.deleted).toBe(true);
    const delRev=await call('get_note_revision',{path:'Tracked.md',revision:deleted.sha});
    expect(delRev.deleted).toBe(true);expect(delRev.text).toBeNull();
    await call('restore_revision',{path:'Tracked.md',revision:created.sha,expected_sha:null,operation_id:'tracked-restore-0001'});
    expect((await call('get_note',{path:'Tracked.md'})).text).toBe('base');
    expect((await call('get_write_status',{operation_id:args.operation_id})).delivery).toBe('superseded');
  });

});
