import { digest, HttpError, notePath, validateMarkdown } from '../shared';
export type Head = {sha:string; size:number; deleted:boolean};
export type Manifest = {commit:string; heads:Record<string,Head>};
export type Revision = {path:string; content:string|null; previous:string|null; at:string};
export const MANIFEST = 'vault/manifest.json';
export const revisionKey = (sha:string)=>'vault/revisions/'+sha+'.json';
export const validSha = (sha:unknown):sha is string=>typeof sha==='string'&&/^[a-f0-9]{64}$/.test(sha);
const invalid=()=>new HttpError(503,'Invalid R2 vault data. Restore from a verified backup.');
export async function parseManifest(raw:string):Promise<Manifest>{
  let m:Manifest;
  try {m=JSON.parse(raw);}catch{throw invalid();}
  if(!m||!validSha(m.commit)||!m.heads||typeof m.heads!=='object'||Array.isArray(m.heads)||await digest(JSON.stringify(m.heads))!==m.commit) throw invalid();
  const names=new Set<string>();
  for(const [path,head] of Object.entries(m.heads)){
    try{notePath(path);}catch{throw invalid();}
    if(!head||!validSha(head.sha)||typeof head.deleted!=='boolean'||!Number.isSafeInteger(head.size)||head.size<0||head.size>262144||(head.deleted&&head.size!==0))throw invalid();
    // Deleted paths may legitimately have the same case-folded name as a live path.
    if(!head.deleted){const name=path.toLowerCase();if(names.has(name))throw invalid();names.add(name);}
  }
  return m;
}
export async function parseRevision(raw:string,sha:string):Promise<Revision>{
  if(!validSha(sha)||await digest(raw)!==sha)throw invalid();
  let r:Revision;
  try{r=JSON.parse(raw);notePath(r.path);if(r.content!==null)validateMarkdown(r.content);}catch{throw invalid();}
  if((r.previous!==null&&!validSha(r.previous))||typeof r.at!=='string'||!Number.isFinite(Date.parse(r.at)))throw invalid();
  return r;
}
// Shared by the backup verifier and source reads.
export function checkHead(path:string,head:Head,r:Revision){
  if(r.path!==path||head.deleted!==(r.content===null)||head.size!==(r.content===null?0:new TextEncoder().encode(r.content).length))throw invalid();
}
