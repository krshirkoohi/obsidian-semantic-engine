import { readFile } from 'node:fs/promises';
const [path,revision]=process.argv.slice(2);
if(!path)throw new Error('Usage: npm run recover -- "Folder/Note.md" [revision-to-restore]');
const saved=JSON.parse(await readFile('artifacts/connection.credentials.json','utf8'));
async function api(route,method='GET',body){
  const response=await fetch(saved.server+route,{method,headers:{Authorization:'Bearer '+saved.deviceSyncToken,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  if(!response.ok)throw new Error(`Vault request failed (${response.status}). No restore confirmed.`);
  return response.json();
}
const limit=revision?100:20;
const history=await api(`/api/history?path=${encodeURIComponent(path)}&limit=${limit}`);
if(!revision){
  for(const version of history.versions)console.log(version.sha,version.at,version.deleted?'deleted':'\n'+version.content);
  if(history.truncated)console.log('Showing newest 20 revisions. Pass a revision SHA to search up to 100 revisions.');
}else{
  const selected=history.versions.find(v=>v.sha===revision&&!v.deleted);
  if(!selected)throw new Error('Choose a non-deleted revision from the history list.');
  const current=history.versions[0];
  const restored=await api('/api/note','PUT',{path,content:selected.content,expected_sha:current.deleted?null:current.sha});
  console.log('Restored as new revision:',restored.sha);
}
