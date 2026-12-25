/* Durable per-field outbox shared by the sprint and the original course.
 * Only a short-lived loopback pairing key ever enters the tab. */
(function(){
'use strict';
const prefix = 'de.practice.v1.';
const session = 'de.pair.v1';
const remote = 'http://127.0.0.1:8765/api/sync';
const blank = {progress:'Ready', coldScore:null, mockScore:null, miss:'', retry:null, planned:null,
  sqlDone:false, pythonDone:false, designDone:false, projectDone:false,
  sqlCode:'', pythonCode:'', recallNotes:'', designNotes:'', projectNotes:'', tracker:null, playground:null};
const fields = Object.keys(blank);
const classic = {tracker:'daily-executor.v4',playground:'daily-executor.playground'};
let pair, linkMap={}, working=false, again=false, retryTimer, checkpoint, failures=0, lastSuccess=0;
let message='This browser only', mode='local', lastCommit='', volatile=false;
const items = new Map();
function storageKey(day,key){return prefix+day+'.'+key}
function notify(type,detail){window.dispatchEvent(new CustomEvent('practice:'+type,{detail}))}
function status(msg,state){
  message=msg;mode=state;notify('status',summary());
}
function summary(){
  const entries = [...items.values()];
  const pending = entries.filter(a=>a.dirty).length;
  const conflicts = entries.filter(a=>a.conflict !== undefined);
  return {paired:!!pair,pending,conflicts,lastCommit,lastSuccess,
    mode:volatile?'error':conflicts.length?'conflict':mode,
    message:volatile?'Storage full. Export now.':conflicts.length?'Resolve conflicting edits':message};
}
function put(rec){
  items.set(storageKey(rec.day,rec.key),rec);
  try {localStorage.setItem(storageKey(rec.day,rec.key),JSON.stringify(rec))}
  catch(_){volatile=true;}
}
function restore(key,value){
  if(!key || !key.startsWith(prefix) || !value)return;
  try{
    const rec=JSON.parse(value);
    if(key===storageKey(rec.day,rec.key)&&fields.includes(rec.key))items.set(key,rec);
  }catch(_){volatile=true}
}
try{
  let token=new URLSearchParams(location.hash.slice(1)).get('pair');
  if(token && /^[\w-]{43}$/.test(token)){
    history.replaceState(null,'',location.pathname+location.search);
    sessionStorage.setItem(session,token);
  }
  pair=sessionStorage.getItem(session);
  for(let i=0;i<localStorage.length;i++){
    const key=localStorage.key(i);
    if(key && key.startsWith(prefix))restore(key,localStorage.getItem(key));
  }
  lastCommit=localStorage.getItem('de.lastCommit')||'';
} catch(_){volatile=true;}
function get(day,key){
  const rec=items.get(storageKey(day,key));
  return rec?rec.value:blank[key];
}
function set(day,key,value,auto=false){
  if(!fields.includes(key)||get(day,key)===value)return;
  const prev=items.get(storageKey(day,key));
  const base=prev?prev.base:blank[key];
  // Even a revert must be queued if the earlier edit could be in flight.
  put({day,key,value,base,dirty:true,conflict:prev?.conflict});
  status(pair?'Changes queued':'Saved in this browser','queued');
  if(auto)schedule();
}
function schedule(){
  if(!pair)return;
  clearTimeout(checkpoint);
  checkpoint=setTimeout(()=>flush('checkpoint'),700);
}
function accept(rows,sent,conflicts){
  const changed=[];
  for(const [day,fieldsInRow] of Object.entries(rows)){
    if(!/^(0[1-9]|[12]\d|30|classic)$/.test(day))continue;
    for(const [key,current] of Object.entries(fieldsInRow)){
      if(!fields.includes(key))continue;
      const name=storageKey(day,key), old=items.get(name);
      const edit=sent.get(name);
      if(old?.dirty){
        if(conflicts.some(([d,k])=>d===day&&k===key)){
          put({...old,conflict:current});
          continue;
        }
        if(!edit||conflicts.length||old.conflict!==undefined)continue;
        if(old.value!==edit.value){
          put({...old,base:current,dirty:true});
          continue;
        }
      }
      if(old && !old.dirty && old.value===current)continue;
      if(!old && current===blank[key])continue;
      put({day,key,base:current,value:current,dirty:false});
      if(!old||old.value!==current)changed.push([day,key]);
    }
  }
  notify('refresh',changed);
}
async function flush(reason='manual'){
  clearTimeout(checkpoint);
  if(!pair){status('Saved in this browser','local');return}
  if(working){again=true;return}
  clearTimeout(retryTimer);
  const sent=new Map([...items].filter(([,r])=>r.dirty && r.conflict===undefined));
  const changes=[...sent.values()].map(({day,key,base,value})=>({day,key,base,value}));
  working=true;
  status('Syncing…','saving');
  const controller=new AbortController();
  const cutoff=setTimeout(()=>controller.abort(),120000);
  try {
    const res=await fetch(remote,{method:'POST',cache:'no-store',credentials:'omit',redirect:'error',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+pair},
      body:JSON.stringify({reason,changes}),signal:controller.signal});
    const data=await res.json();
    if(!res.ok||!data.rows||!Array.isArray(data.conflicts)){
      if(res.status===401){pair=null;sessionStorage.removeItem(session)}
      status(data.error||'Sync failed. Changes queued.','error');
      if(res.status>=500)retry();
      return;
    }
    failures=0;
    linkMap=data.links||{};
    if(data.commit){lastCommit=data.commit;try{localStorage.setItem('de.lastCommit',lastCommit)}catch(_){volatile=true}}
    accept(data.rows,sent,data.conflicts);
    lastSuccess=Date.now();
    const count=summary().pending;
    status(count?'Changes queued':'Synced · '+new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}),count?'queued':'ok');
    if(data.conflicts.length && changes.length>data.conflicts.length)again=true;
  } catch(_){
    status('Connection lost. Changes queued.','error');
    retry();
  } finally{
    clearTimeout(cutoff); working=false;
    if(again){again=false;schedule()}
  }
}
function retry(){
  if(pair)retryTimer=setTimeout(()=>flush('retry'),Math.min(300000,15000*2**Math.min(failures++,5)));
}
function resolve(day,key,preferMine){
  const old=items.get(storageKey(day,key));
  if(!old||old.conflict===undefined)return;
  const value=preferMine?old.value:old.conflict;
  put({day,key,base:old.conflict,value,dirty:value!==old.conflict});
  notify('refresh',[[day,key]]);flush('manual');
}
function disconnect(){
  clearTimeout(checkpoint);clearTimeout(retryTimer);pair=null;
  sessionStorage.removeItem(session);
  status('This browser only','local');
}
function snapshot(){
  return JSON.stringify({version:1,exported:new Date().toISOString(),fields:[...items.values()]},null,2);
}
function classicSave(key,auto){
  try{
    const v=localStorage.getItem(classic[key]);
    if(v!==null)set('classic',key,v,auto);
  }catch(_){volatile=true;status('Could not save locally','error')}
}
window.PracticeSync={get,set,flush,resolve,summary,disconnect,snapshot,link:day=>linkMap[day]};
window.addEventListener('storage',e=>{
  if(e.key?.startsWith(prefix)){
    restore(e.key,e.newValue);
    notify('refresh',[]);notify('status',summary());
  }
});
window.addEventListener('de:progress',e=>classicSave(e.detail.key,!!e.detail.checkpoint));
window.addEventListener('online',()=>{if(pair)flush('resume')});
document.addEventListener('visibilitychange',()=>{
  if(!pair)return;
  if(document.hidden && summary().pending)flush('close');
  else if(!document.hidden&&(Date.now()-lastSuccess>300000||summary().pending))flush('resume');
});
setInterval(()=>{if(pair)flush('interval')},300000);
// Import a pre-existing classic session only on the very first pairing.
// Later restores stay explicit, so an old tab cannot replace newer answers.
if(pair){
  for(const key of Object.keys(classic)){
    if(!items.has(storageKey('classic',key)))classicSave(key,false);
  }
  setTimeout(()=>flush('open'),0);
}
})();
