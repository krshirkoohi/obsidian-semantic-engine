// Explicit operator command. Never reads deployment credentials or runs on import.
// Backups contain sensitive Markdown, including deleted and excluded paths.
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
const exec=promisify(execFile);
const manifestKey='vault/manifest.json';
const keyFor=sha=>'vault/revisions/'+sha+'.json';

// Verify every committed history chain, not just live heads. Stream one object
// at a time, and publish the manifest last on both export and restore.
export async function verifySnapshot(get, integrity, onRevision=async()=>{}){
  const raw=await get(manifestKey);
  const manifest=await integrity.parseManifest(raw);
  const visited=new Set();
  for(const [path,head] of Object.entries(manifest.heads)){
    let sha=head.sha,first=true;
    while(sha){
      if(visited.has(sha))throw new Error('Repeated or cyclic revision in snapshot.');
      visited.add(sha);
      const key=keyFor(sha), body=await get(key), revision=await integrity.parseRevision(body,sha);
      if(revision.path!==path)throw new Error('History path mismatch.');
      if(first)integrity.checkHead(path,head,revision);
      await onRevision(key,body);
      first=false;sha=revision.previous;
    }
  }
  return {raw,commit:manifest.commit,notes:Object.values(manifest.heads).filter(h=>!h.deleted).length,revisions:visited.size};
}
export async function exportSnapshot(get,put,integrity){
  const result=await verifySnapshot(get,integrity,put);
  await put(manifestKey,result.raw);
  return result;
}
export async function restoreSnapshot(get,put,integrity){
  // Verify entire archive before writing anything. Destination must exclusively
  // belong to this restoration; the final put must refuse an existing manifest.
  await verifySnapshot(get,integrity);
  return exportSnapshot(get,put,integrity);
}
async function loadIntegrity(dir){
  const outfile=join(dir,'integrity.mjs');
  await build({entryPoints:[resolve('src/worker/r2-integrity.ts')],outfile,bundle:true,platform:'node',format:'esm'});
  return import(pathToFileURL(outfile).href);
}
async function main(){
  const [mode,dir,bucket,...flags]=process.argv.slice(2);
  if(!['export','verify','restore-local'].includes(mode)||!dir)throw new Error('Usage: npm run backup -- export <new-directory> <bucket> --remote | verify <directory> | restore-local <directory> <new-local-r2-directory>');
  const temp=await mkdtemp(join(tmpdir(),'semantic-backup-'));
  try{
    const integrity=await loadIntegrity(temp),root=resolve(dir);
    const getFile=key=>readFile(join(root,key),'utf8');
    let result;
    if(mode==='verify'){result=await verifySnapshot(getFile,integrity);}
    else if(mode==='export'){
      if(!bucket||!/^[a-z0-9][a-z0-9-]+$/.test(bucket)||flags.join(' ')!=='--remote')throw new Error('Export requires an explicit bucket and --remote.');
      // Atomic directory creation: never overwrite existing backup.
      await mkdir(root,{mode:0o700}); 
      const get=async key=>{
        const file=join(temp,'object.json');await rm(file,{force:true});
        await exec('node_modules/.bin/wrangler',['r2','object','get',bucket+'/'+key,'--remote','--file',file],{timeout:120000});
        return readFile(file,'utf8');
      };
      const put=async(key,body)=>{const file=join(root,key);await mkdir(dirname(file),{recursive:true,mode:0o700});await writeFile(file,body,{mode:0o600,flag:'wx'});};
      result=await exportSnapshot(get,put,integrity);
      await verifySnapshot(getFile,integrity);
    }else{
      if(!bucket||flags.length)throw new Error('Restore requires a NEW local directory. No remote restore is supported by this command.');
      const destination=resolve(bucket);
      await verifySnapshot(getFile,integrity);
      await mkdir(destination,{mode:0o700});
      const mf=new Miniflare(convertV4MiniflareOptions({
        resourcePersistencePath:destination,
        modules:true,script:'export default {fetch(){return new Response("isolated backup restore")}}',
        compatibilityDate:'2026-10-01',r2Buckets:{VAULT_R2:'restored-vault'}
      }));
      try{
        const target=await mf.getR2Bucket('VAULT_R2');
        const put=async(key,body)=>{if(!await target.put(key,body,{onlyIf:{etagDoesNotMatch:'*'}}))throw new Error('Restore destination already contains an object.');};
        result=await restoreSnapshot(getFile,put,integrity);
        await verifySnapshot(async key=>{const object=await target.get(key);if(!object)throw new Error('Restored object missing.');return object.text();},integrity);
      }finally{await mf.dispose();}
    }
    console.log(JSON.stringify({commit:result.commit,notes:result.notes,revisions:result.revisions}));
  }finally{await rm(temp,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
