import { digest, included, type BaseNote, type NoteContent, type RemoteNote } from '../shared';
export interface LocalVault {
  paths(): Promise<string[]>;
  read(path: string): Promise<string | null>;
  replace(path: string, content: string, expected: string | null): Promise<void>;
  trash(path: string, expected: string): Promise<void>;
  conflict(path: string, remote: string, sha: string): Promise<void>;
}
export interface RemoteVault {
  list(): Promise<RemoteNote[]>;
  read(path: string): Promise<NoteContent>;
  write(path: string, content: string, sha: string | null): Promise<RemoteNote>;
  remove(path: string, sha: string): Promise<void>;
}
export interface SyncState {
  files: Record<string, BaseNote>;
  deleted: string[];
  conflicts: Record<string,string>;
  pending?: Record<string,{hash:string; expected:string|null}>;
}
export const emptyState = (): SyncState => ({files:{},deleted:[],conflicts:{},pending:{}});
export async function syncVault(local:LocalVault, remote:RemoteVault, state:SyncState, checkpoint:()=>Promise<void>, excluded:string[] = []) {
  // Older plugin checkpoints do not contain pending writes.
  const pending=state.pending ??= {};
  const remoteNotes=(await remote.list()).filter(n=>included(n.path,excluded));
  const remoteMap=new Map(remoteNotes.map(n=>[n.path,n]));
  const paths=new Set([...(await local.paths()).filter(p=>included(p,excluded)),...remoteMap.keys(),...Object.keys(state.files).filter(p=>included(p,excluded)),...Object.keys(pending).filter(p=>included(p,excluded))]);
  const deletions:{path:string;sha:string}[]=[];
  let pulled=0,pushed=0,deleted=0;
  const failures:string[]=[];
  const push=async(path:string,text:string,hash:string,expected:string|null)=>{
    pending[path]={hash,expected};
    await checkpoint(); // Record the intended content before sending it.
    const written=await remote.write(path,text,expected);
    state.files[path]={sha:written.sha,hash};delete pending[path];
    return written;
  };
  for (const path of [...paths].sort()) {
    try {
      const text=await local.read(path);
      let r=remoteMap.get(path);
      let base=state.files[path];
      // A request can commit successfully even when its response is lost.
      // Adopt only the exact attempted content, not unrelated remote edits.
      if(r&&pending[path]&&r.sha!==pending[path].expected) {
        const fresh=await remote.read(path);
        if(await digest(fresh.content)===pending[path].hash) {
          base=state.files[path]={sha:fresh.sha,hash:pending[path].hash};
          r=fresh;delete pending[path];await checkpoint();
        }
      }
      const hash=text===null?null:await digest(text);
      if(text!==null) state.deleted=state.deleted.filter(p=>p!==path);
      if(text===null&&!r) {delete pending[path];delete state.files[path];delete state.conflicts[path];state.deleted=state.deleted.filter(p=>p!==path);await checkpoint();continue;}
      if(text===null&&r) {
        if(base&&state.deleted.includes(path)) {
          if(r.sha!==base.sha) {state.conflicts[path]='Deleted here, edited in the cloud. Restore or resolve this note before deleting it.';failures.push(path);await checkpoint();continue;}
          deletions.push({path,sha:base.sha});continue;
        }
        const fresh=await remote.read(path);
        await local.replace(path,fresh.content,null);
        state.files[path]={sha:fresh.sha,hash:await digest(fresh.content)};delete state.conflicts[path];pulled++;await checkpoint();continue;
      }
      if(text!==null&&!r) {
        if(base) {
          // Absence is not proof of an intentional deletion (e.g. restored or reset storage).
          // Retain the working copy until the owner explicitly resolves it.
          state.conflicts[path]='Missing in the cloud. Local note retained. Restore it to the cloud or verify deletion and remove it locally.';failures.push(path);await checkpoint();continue;
        }
        await push(path,text,hash!,null);delete state.conflicts[path];pushed++;await checkpoint();continue;
      }
      if(text!==null&&r) {
        if(base&&r.sha===base.sha) {
          if(hash!==base.hash) {await push(path,text,hash!,base.sha);pushed++;}
          delete state.conflicts[path];await checkpoint();continue;
        }
        const fresh=await remote.read(path), remoteHash=await digest(fresh.content);
        if(hash===remoteHash) {delete pending[path];state.files[path]={sha:fresh.sha,hash:remoteHash};delete state.conflicts[path];await checkpoint();continue;}
        if(base&&hash===base.hash) {
          await local.replace(path,fresh.content,text);delete pending[path];state.files[path]={sha:fresh.sha,hash:remoteHash};delete state.conflicts[path];pulled++;await checkpoint();continue;
        }
        await local.conflict(path,fresh.content,fresh.sha);
        state.conflicts[path]='Both copies differ. Your note is unchanged; the cloud copy is in Semantic Engine Conflicts.';failures.push(path);await checkpoint();
      }
    } catch(e) {failures.push(path);state.conflicts[path]=e instanceof Error?e.message:'Sync failed; changes kept locally.';await checkpoint();}
  }
  // Finish uploads before deletions: a failed rename upload must not delete the source.
  if(!failures.length) for(const item of deletions) {
    try {
      if(await local.read(item.path)!==null) continue;
      await remote.remove(item.path,item.sha);delete pending[item.path];delete state.files[item.path];delete state.conflicts[item.path];state.deleted=state.deleted.filter(p=>p!==item.path);deleted++;await checkpoint();
    } catch(e) {failures.push(item.path);state.conflicts[item.path]=e instanceof Error?e.message:'Delete failed.';await checkpoint();}
  }
  return {pulled,pushed,deleted,conflicts:[...new Set(failures)]};
}
