import { describe,it,expect } from 'vitest';
import { harness } from './helpers';
import { R2Vault } from '../src/worker/r2';
import { deliveryReceipt, emptyState, syncVault, type LocalVault, type RemoteVault } from '../src/plugin/sync';
import { digest } from '../src/shared';
import type { Env } from '../src/worker/types';

// Real R2 binding exercised by Miniflare, with independent simulated offline clients.
describe('durable revision delivery',()=>{
  it('commits once, survives a lost response and rejects reused IDs and stale edits',async()=>{
    const h=await harness('r2');
    try {
      const vault=new R2Vault({...h.bindings,EXCLUDED_PREFIXES:'Private'} as unknown as Env);
      const first=await vault.operate({id:'create-operation-001',path:'Daily.md',kind:'write',expected:null,content:'base'});
      expect((await vault.operationStatus('create-operation-001')).delivery).toBe('pending');
      const append={id:'append-operation-001',path:'Daily.md',kind:'append' as const,expected:first.sha,content:'\nAI edit'};
      const a=await vault.operate(append);
      const replay=await new R2Vault({...h.bindings} as unknown as Env).operate(append);
      expect(replay.sha).toBe(a.sha);
      expect((await vault.read('Daily.md')).content).toBe('base\nAI edit');
      await expect(vault.operate({...append,content:'different'})).rejects.toThrow('already used');
      await expect(vault.operate({...append,id:'stale-operation-0001'})).rejects.toThrow('changed');
      expect((await vault.history('Daily.md')).versions).toHaveLength(2);
      expect((await vault.operationStatus('create-operation-001')).delivery).toBe('superseded');
      expect((await vault.deliveryQueue()).deliveries).toEqual([{id:append.id,path:'Daily.md',sha:a.sha,deleted:false}]);
      expect((await h.api('/api/ack','POST',{operation_id:append.id,device_id:'test-device-0000001',sha:first.sha,status:'applied'})).status).toBe(409);
      expect((await h.call('/api/deliveries')).status).toBe(401);
      expect((await h.api('/api/ack','POST',{operation_id:append.id,device_id:'test-device-0000001',sha:a.sha,status:'applied'})).status).toBe(200);
      expect((await vault.operationStatus(append.id)).applied_devices).toEqual(['test-device-0000001']);
      await vault.operate({id:'restore-operation-001',path:'Daily.md',kind:'restore',expected:a.sha,revision:first.sha});
      expect((await vault.read('Daily.md')).content).toBe('base');
      expect((await h.sync()).complete).toBe(true);
    } finally {await h.close();}
  });
  it('preserves offline edits, confirms only matching local revisions, and delivers to clean devices',async()=>{
    const h=await harness('r2');
    try {
      const vault=new R2Vault(h.bindings as unknown as Env);
      const first=await vault.write('Daily.md','base',null);
      const remote:RemoteVault={list:async()=>(await vault.list()).notes,read:p=>vault.read(p),write:(p,c,s)=>vault.write(p,c,s),remove:async(p,s)=>{await vault.remove(p,s);}};
      const client=(text:string)=>{
        const files=new Map([['Daily.md',text]]),copies=new Map<string,string>(),state=emptyState();
        const local:LocalVault={paths:async()=>[...files.keys()],read:async p=>files.get(p)??null,replace:async(p,c,e)=>{if((files.get(p)??null)!==e)throw Error('local changed');files.set(p,c);},trash:async p=>{files.delete(p);},conflict:async(p,c)=>{copies.set(p,c);}};
        return {local,files,copies,state};
      };
      const a=client('base'),b=client('base');
      for(const x of [a,b])x.state.files['Daily.md']={sha:first.sha,hash:await digest('base')};
      a.files.set('Daily.md','offline human edit');
      const edit=await vault.operate({id:'offline-operation-001',path:'Daily.md',kind:'append',expected:first.sha,content:'\nAI edit'});
      const item=(await vault.deliveryQueue()).deliveries[0];
      expect(await deliveryReceipt(b.local,b.state,item)).toBeNull();
      await syncVault(a.local,remote,a.state,async()=>{});
      await syncVault(b.local,remote,b.state,async()=>{});
      expect(a.files.get('Daily.md')).toBe('offline human edit');
      expect(a.copies.get('Daily.md')).toBe('base\nAI edit');
      expect(await deliveryReceipt(a.local,a.state,item)).toBe('conflict');
      expect(await deliveryReceipt(b.local,b.state,item)).toBe('applied');
      await vault.acknowledge(item.id,'test-device-0000001',edit.sha,'conflict');
      await vault.acknowledge(item.id,'test-device-0000002',edit.sha,'applied');
      const status=await vault.operationStatus(item.id);
      expect(status.delivery).toBe('conflict');
      expect(status.conflict_devices).toEqual(['test-device-0000001']);
      expect(status.applied_devices).toEqual(['test-device-0000002']);
      // Once the conflicting device resolves and acknowledges applied, delivery becomes acknowledged.
      await vault.acknowledge(item.id,'test-device-0000001',edit.sha,'applied');
      const resolved=await vault.operationStatus(item.id);
      expect(resolved.delivery).toBe('acknowledged');
      expect(resolved.conflict_devices).toEqual([]);
      expect(resolved.applied_devices.sort()).toEqual(['test-device-0000001','test-device-0000002']);
      expect((await vault.read('Daily.md')).content).toBe('base\nAI edit');
      const concurrent=await Promise.allSettled(['one','two'].map((content,i)=>vault.operate({id:'parallel-operation-00'+i,path:'Daily.md',kind:'write',expected:edit.sha,content})));
      expect(concurrent.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    }finally{await h.close();}
  });
  it('archives superseded operations without losing idempotency, receipts or status',async()=>{
    const h=await harness('r2');
    try {
      const vault=new R2Vault(h.bindings as unknown as Env, 3);
      const op1=await vault.operate({id:'archive-op-00000001',path:'Log.md',kind:'write',expected:null,content:'v1'});
      const op2=await vault.operate({id:'archive-op-00000002',path:'Log.md',kind:'write',expected:op1.sha,content:'v2'});
      const op3=await vault.operate({id:'archive-op-00000003',path:'Log.md',kind:'write',expected:op2.sha,content:'v3'});
      const op4=await vault.operate({id:'archive-op-00000004',path:'Log.md',kind:'write',expected:op3.sha,content:'v4'});
      const r2=h.bindings.VAULT_R2 as R2Bucket;
      const manifest=await (await r2.get('vault/manifest.json'))!.json<{operations:Record<string,unknown>}>();
      expect(Object.keys(manifest.operations)).not.toContain('archive-op-00000001');
      expect(Object.keys(manifest.operations)).toContain('archive-op-00000004');
      // Replaying an archived operation with identical parameters succeeds idempotently.
      const replay=await vault.operate({id:'archive-op-00000001',path:'Log.md',kind:'write',expected:null,content:'v1'});
      expect(replay.sha).toBe(op1.sha);
      expect((replay as {replayed?:boolean}).replayed).toBe(true);
      // Reusing an archived operation ID with different parameters is rejected.
      await expect(vault.operate({id:'archive-op-00000001',path:'Log.md',kind:'write',expected:null,content:'tampered'})).rejects.toThrow('already used');
      // Status and late receipts remain accessible for archived operations.
      const st=await vault.operationStatus('archive-op-00000001');
      expect(st.archived).toBe(true);
      expect(st.delivery).toBe('superseded');
      await vault.acknowledge('archive-op-00000001','test-device-0000001',op1.sha,'applied');
      expect((await vault.operationStatus('archive-op-00000001')).applied_devices).toEqual(['test-device-0000001']);
      expect((await vault.read('Log.md')).sha).toBe(op4.sha);
    }finally{await h.close();}
  });
  it('converges search index across delete and restore, and survives simulated device restart',async()=>{
    const h=await harness('r2');
    try {
      const vault=new R2Vault(h.bindings as unknown as Env);
      const created=await vault.operate({id:'converge-create-0001',path:'Restart.md',kind:'write',expected:null,content:'# Restart\nUnique amber falcon phrase.'});
      expect((await h.sync()).complete).toBe(true);
      const s1=await (await h.api('/api/search','POST',{query:'amber falcon'})).json() as {results:{id:string}[]};
      expect(s1.results.map(r=>r.id)).toContain('Restart.md');

      // Simulate device syncing, persisting state to JSON, restarting, editing offline, then reconnecting.
      const remote:RemoteVault={list:async()=>(await vault.list()).notes,read:p=>vault.read(p),write:(p,c,s)=>vault.write(p,c,s),remove:async(p,s)=>{await vault.remove(p,s);}};
      const files=new Map<string,string>(), copies=new Map<string,string>();
      const local:LocalVault={paths:async()=>[...files.keys()],read:async p=>files.get(p)??null,replace:async(p,c,e)=>{if((files.get(p)??null)!==e)throw Error('changed');files.set(p,c);},trash:async p=>{files.delete(p);},conflict:async(p,c)=>{copies.set(p,c);}};
      let state=emptyState();
      let persisted='';
      await syncVault(local,remote,state,async()=>{persisted=JSON.stringify(state);});
      expect(files.get('Restart.md')).toContain('amber falcon');

      // Restart: reload state from persisted JSON, edit offline while AI deletes in cloud.
      state=JSON.parse(persisted);
      files.set('Restart.md','# Restart\nOffline edit after restart.');
      await vault.operate({id:'converge-delete-0001',path:'Restart.md',kind:'delete',expected:created.sha});
      expect((await h.sync()).complete).toBe(true);
      const s2=await (await h.api('/api/search','POST',{query:'amber falcon'})).json() as {results:{id:string}[]};
      expect(s2.results.map(r=>r.id)).not.toContain('Restart.md');

      // Device reconnects: offline edit is preserved and reports conflict for the delete op.
      await syncVault(local,remote,state,async()=>{persisted=JSON.stringify(state);});
      expect(files.get('Restart.md')).toBe('# Restart\nOffline edit after restart.');
      const delItem=(await vault.deliveryQueue()).deliveries.find(d=>d.id==='converge-delete-0001')!;
      expect(delItem.deleted).toBe(true);
      expect(await deliveryReceipt(local,state,delItem)).toBe('conflict');

      // Restore deleted note in cloud and verify search convergence.
      await vault.operate({id:'converge-restore-001',path:'Restart.md',kind:'restore',expected:null,revision:created.sha});
      expect((await h.sync()).complete).toBe(true);
      const s3=await (await h.api('/api/search','POST',{query:'amber falcon'})).json() as {results:{id:string}[]};
      expect(s3.results.map(r=>r.id)).toContain('Restart.md');
    }finally{await h.close();}
  });
});
