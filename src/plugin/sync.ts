import { CONFLICT_FOLDER, digest, HttpError, included, type BaseNote, type NoteContent, type RemoteNote } from '../shared';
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
}
export const emptyState = (): SyncState => ({files:{},deleted:[],conflicts:{}});

export function isConflictError(e: unknown): boolean {
  if (e instanceof HttpError) {
    return e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
  }
  const msg = e instanceof Error ? e.message : '';
  return /already exists|256 KiB|not allowed|excluded/i.test(msg);
}

export interface SyncProgress {
  done: number;
  total: number;
  pushed: number;
  pulled: number;
  deleted: number;
  currentPath: string;
}

export async function syncVault(
  local:LocalVault,
  remote:RemoteVault,
  state:SyncState,
  checkpoint:()=>Promise<void>,
  excluded:string[] = [],
  onProgress?: (progress: SyncProgress) => void
) {
  const remoteNotes=(await remote.list()).filter(n=>included(n.path,excluded));
  const remoteMap=new Map(remoteNotes.map(n=>[n.path,n]));
  const paths=new Set([...(await local.paths()).filter(p=>included(p,excluded)),...remoteMap.keys(),...Object.keys(state.files).filter(p=>included(p,excluded))]);
  const sortedPaths=[...paths].sort();
  const total=sortedPaths.length;
  const deletions:{path:string;sha:string}[]=[];
  let pulled=0,pushed=0,deleted=0,done=0,blockDeletes=false;
  const failures:string[]=[], transient:string[]=[];
  const report=(currentPath:string)=>onProgress?.({done,total,pushed,pulled,deleted,currentPath});
  for (const path of sortedPaths) {
    done++;
    try {
      const text=await local.read(path), r=remoteMap.get(path), base=state.files[path];
      const hash=text===null?null:await digest(text);
      if(text!==null) state.deleted=state.deleted.filter(p=>p!==path);
      if(text===null&&!r) {delete state.files[path];delete state.conflicts[path];state.deleted=state.deleted.filter(p=>p!==path);await checkpoint();continue;}
      if(text===null&&r) {
        if(base&&state.deleted.includes(path)) {
          if(r.sha!==base.sha) {
            const fresh=await remote.read(path);
            await local.conflict(path,fresh.content,fresh.sha);
            state.conflicts[path]='Deleted here, edited in the cloud. Cloud copy saved in Semantic Engine Conflicts; restore or resolve before deleting.';
            failures.push(path);await checkpoint();continue;
          }
          deletions.push({path,sha:base.sha});continue;
        }
        const fresh=await remote.read(path);
        await local.replace(path,fresh.content,null);
        state.files[path]={sha:fresh.sha,hash:await digest(fresh.content)};delete state.conflicts[path];pulled++;await checkpoint();report(path);continue;
      }
      if(text!==null&&!r) {
        if(base) {
          if(hash===base.hash) {await local.trash(path,text);delete state.files[path];delete state.conflicts[path];deleted++;await checkpoint();continue;}
          state.conflicts[path]='Edited here, deleted in the cloud. Choose which version to keep.';failures.push(path);await checkpoint();continue;
        }
        // Handle case-only rename on case-insensitive filesystems (macOS/iOS APFS):
        // remove the unchanged case-variant source first so the server does not reject with 409.
        const caseSource=state.deleted.find(old=>old!==path&&old.toLowerCase()===path.toLowerCase());
        if(caseSource) {
          const oldBase=state.files[caseSource], oldRemote=remoteMap.get(caseSource);
          if(oldBase&&oldRemote&&oldRemote.sha===oldBase.sha&&await local.read(caseSource)===null) {
            await remote.remove(caseSource,oldBase.sha);
            remoteMap.delete(caseSource);
            const queued=deletions.findIndex(d=>d.path===caseSource);
            if(queued!==-1) deletions.splice(queued,1);
            delete state.files[caseSource];delete state.conflicts[caseSource];
            state.deleted=state.deleted.filter(p=>p!==caseSource);
            deleted++;await checkpoint();
          }
        }
        const written=await remote.write(path,text,null);
        state.files[path]={sha:written.sha,hash:hash!};delete state.conflicts[path];pushed++;await checkpoint();report(path);continue;
      }
      if(text!==null&&r) {
        if(base&&r.sha===base.sha) {
          if(hash!==base.hash) {const written=await remote.write(path,text,base.sha);state.files[path]={sha:written.sha,hash:hash!};pushed++;report(path);}
          delete state.conflicts[path];await checkpoint();continue;
        }
        const fresh=await remote.read(path), remoteHash=await digest(fresh.content);
        if(hash===remoteHash) {state.files[path]={sha:fresh.sha,hash:remoteHash};delete state.conflicts[path];await checkpoint();continue;}
        if(base&&hash===base.hash) {
          await local.replace(path,fresh.content,text);state.files[path]={sha:fresh.sha,hash:remoteHash};delete state.conflicts[path];pulled++;await checkpoint();report(path);continue;
        }
        await local.conflict(path,fresh.content,fresh.sha);
        state.conflicts[path]='Both copies differ. Your note is unchanged; the cloud copy is in Semantic Engine Conflicts.';failures.push(path);await checkpoint();
      }
    } catch(e) {
      blockDeletes=true;
      if (isConflictError(e)) {
        failures.push(path);
        state.conflicts[path]=e instanceof Error?e.message:'Sync conflict; changes kept locally.';
        await checkpoint();
      } else {
        transient.push(path);
      }
    }
  }
  // Finish uploads before deletions: a failed rename upload must not delete the source.
  if(!blockDeletes) for(const item of deletions) {
    try {
      if(await local.read(item.path)!==null) continue;
      await remote.remove(item.path,item.sha);delete state.files[item.path];delete state.conflicts[item.path];state.deleted=state.deleted.filter(p=>p!==item.path);deleted++;await checkpoint();
    } catch(e) {
      if (isConflictError(e)) {
        failures.push(item.path);
        state.conflicts[item.path]=e instanceof Error?e.message:'Delete conflict.';
        await checkpoint();
      } else {
        transient.push(item.path);
      }
    }
  }
  return {pulled,pushed,deleted,conflicts:[...new Set(failures)],transient:[...new Set(transient)]};
}

// A receipt must describe a verified local copy, not simply a successful HTTP read.
// Superseded revisions need not be applied; the next sync always reads the live head.
export type Delivery = {id:string;path:string;sha:string;deleted:boolean};
export async function deliveryReceipt(local:LocalVault,state:SyncState,item:Delivery):Promise<'applied'|'conflict'|null> {
  if (state.conflicts[item.path]) return 'conflict';
  const text=await local.read(item.path),base=state.files[item.path];
  if (item.deleted) return text===null&&!base?'applied':null;
  return text!==null&&base?.sha===item.sha&&base.hash===await digest(text)?'applied':null;
}

export function conflictSourcePath(path: string): string | null {
  const prefix = CONFLICT_FOLDER + '/';
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  const match = rest.match(/^(.*)\.remote-[a-f0-9]{12}\.md$/i);
  return match ? match[1] + '.md' : null;
}
