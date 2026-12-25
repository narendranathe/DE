/* Provider credentials stay in the companion. This browser holds a
 * revocable device grant scoped to one private study profile. */
(function(){
'use strict';
const guest = 'de.practice.v1.', authKey='de.device.v2';
let prefix=guest, profile=null, boot=null, closing=false;
const remote = 'http://127.0.0.1:8765/api/sync';
const blank = {progress:'Ready', coldScore:null, mockScore:null, miss:'', retry:null, planned:null,
  sqlDone:false, pythonDone:false, designDone:false, projectDone:false,
  sqlCode:'', pythonCode:'', recallNotes:'', designNotes:'', projectNotes:'', tracker:null, playground:null, location:null};
const fields = Object.keys(blank);
const classic = {tracker:'daily-executor.v4',playground:'daily-executor.playground'};
const loadedClassic = {};
const originalClassic={...classic};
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
  return {paired:!!pair,login:profile?.login||'',pending,conflicts,lastCommit,lastSuccess,
    mode:volatile?'error':conflicts.length?'conflict':mode,
    message:volatile?'Storage full. Export now.':conflicts.length?'Resolve conflicting edits':message};
}
function put(rec){
  items.set(storageKey(rec.day,rec.key),rec);
  try {localStorage.setItem(storageKey(rec.day,rec.key),JSON.stringify(rec))}
  catch(_){volatile=true;}
}
function restore(key,value){
  if(!key || !key.startsWith(prefix) || !value ||
    !/^(0[1-9]|[12]\d|30|classic|resume)\./.test(key.slice(prefix.length)))return;
  try{
    const rec=JSON.parse(value);
    if(key===storageKey(rec.day,rec.key)&&fields.includes(rec.key))items.set(key,rec);
  }catch(_){volatile=true}
}
function validProfile(user){
  return user && /^\d+-[a-f0-9]{64}$/.test(user.account) && /^[a-zA-Z0-9-]{1,39}$/.test(user.login)
    && /^[\w-]{43}$/.test(user.device);
}
function loadCache(user){
  profile=user;pair=user?.device;
  prefix=user?'de.user.'+user.account+'.':guest;
  items.clear();
  for(const [k,name] of Object.entries(originalClassic)){
    classic[k]=user?prefix+'legacy.'+name:name;
    loadedClassic[k]=localStorage.getItem(classic[k]);
  }
  for(let i=0;i<localStorage.length;i++){
    const key=localStorage.key(i);
    if(key && key.startsWith(prefix))restore(key,localStorage.getItem(key));
  }
  lastCommit=localStorage.getItem(prefix+'commit')||'';
  if(user){mode='saving';message='Connecting…'}
}
async function accountRequest(action,token){
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),12000);
  try{
    const res=await fetch(remote.replace('/sync','/'+action),{method:'POST',cache:'no-store',
      credentials:'omit',redirect:'error',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:'{}',signal:controller.signal});
    if(!res.ok)throw Error('Session request failed');
    return await res.json();
  }finally{clearTimeout(timeout)}
}
function importGuest(){
  if(!profile || localStorage.getItem(prefix+'offered'))return;
  const guestKeys=Object.keys(localStorage).filter(k=>k.startsWith(guest)&&
    /^(0[1-9]|[12]\d|30|classic|resume)\./.test(k.slice(guest.length)));
  const classicExists=Object.values(originalClassic).some(k=>localStorage.getItem(k)!==null);
  if(!guestKeys.length&&!classicExists)return;
  if(!confirm('Copy existing guest work on this browser to @'+profile.login+' for private backup? The guest copy stays separate.')){
    localStorage.setItem(prefix+'offered','1');return;
  }
  for(const key of guestKeys){
    try{
      const r=JSON.parse(localStorage.getItem(key));
      if(!items.has(storageKey(r.day,r.key))&&fields.includes(r.key))set(r.day,r.key,r.value);
    }catch(_){volatile=true}
  }
  for(const [k,old] of Object.entries(originalClassic)){
    const value=localStorage.getItem(old);
    if(value!==null&&loadedClassic[k]===null&&!items.has(storageKey('classic',k))){
      localStorage.setItem(classic[k],value);loadedClassic[k]=value;
    }
  }
  localStorage.setItem(prefix+'offered','1');
}
try{
  boot=new URLSearchParams(location.hash.slice(1)).get('pair');
  if(boot)history.replaceState(null,'',location.pathname+location.search);
  const stored=JSON.parse(localStorage.getItem(authKey)||'null');
  loadCache(validProfile(stored)?stored:null);
  sessionStorage.removeItem('de.pair.v1');
}catch(_){volatile=true}
async function connect(){
  if(boot && /^[\w-]{43}$/.test(boot)){
    let user;
    try{user=await accountRequest('session',boot);if(!validProfile(user))throw Error()}
    catch(_){status('Sign-in failed. Restart the companion.','error');return}
    finally{boot=null}
    const old=profile;
    try{
      localStorage.setItem(authKey,JSON.stringify(user));loadCache(user);importGuest();
    }catch(_){volatile=true;return}
    if(old&&old.account===user.account&&old.device!==user.device){
      accountRequest('logout',old.device).catch(()=>{});
    }
  }
  if(pair){
    for(const key of Object.keys(classic)){
      if(!items.has(storageKey('classic',key)))classicSave(key,false);
    }
    setTimeout(()=>flush('open'),0);
  }
}
function get(day,key){
  const rec=items.get(storageKey(day,key));
  return rec?rec.value:blank[key];
}
function set(day,key,value,auto=false){
  if(!fields.includes(key))return;
  const prev=items.get(storageKey(day,key));
  if(get(day,key)===value){
    // A new answer can pass a checkpoint that was already checked.
    if(auto&&prev?.dirty)schedule();
    return;
  }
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
    if(!/^(0[1-9]|[12]\d|30|classic|resume)$/.test(day))continue;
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
  if(closing)return;
  if(!pair){
    status('Saved in this browser','local');return
  }
  if(working){again=true;return}
  clearTimeout(retryTimer);
  const sent=new Map([...items].filter(([,r])=>r.dirty && r.conflict===undefined));
  const changes=[...sent.values()].map(({day,key,base,value})=>({day,key,base,value}));
  const owner=pair;
  working=true;
  status('Syncing…','saving');
  const controller=new AbortController();
  const cutoff=setTimeout(()=>controller.abort(),120000);
  try {
    const res=await fetch(remote,{method:'POST',cache:'no-store',credentials:'omit',redirect:'error',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+pair},
      body:JSON.stringify({reason,changes}),signal:controller.signal});
    const data=await res.json();
    if(closing||owner!==pair)return;
    if(!res.ok||!data.rows||!Array.isArray(data.conflicts)){
      if(res.status===401){leave(false);return}
      status(data.error||'Sync failed. Changes queued.','error');
      if(res.status>=500)retry();
      return;
    }
    failures=0;
    linkMap=data.links||{};
    if(data.commit){lastCommit=data.commit;try{localStorage.setItem(prefix+'commit',lastCommit)}catch(_){volatile=true}}
    accept(data.rows,sent,data.conflicts);
    lastSuccess=Date.now();
    const count=summary().pending;
    status(count?'Changes queued':'Synced · '+new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}),count?'queued':'ok');
    if(data.conflicts.length && changes.length>data.conflicts.length)again=true;
  } catch(_){
    status('Offline · restart companion to sync','error');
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
function leave(clean){
  closing=true;
  clearTimeout(checkpoint);clearTimeout(retryTimer);
  pair=null;
  try{
    if(clean)for(const k of Object.keys(localStorage)){
      if(k.startsWith(prefix)&&k!==prefix+'offered')localStorage.removeItem(k);
    }
    localStorage.removeItem(authKey);
  }catch(_){status('Clear site data to sign out','error');return}
  location.replace(location.pathname);
}
function localPractice(){
  const start=prefix+'pad.', data={};
  try{
    for(const k of Object.keys(localStorage)){
      if(k.startsWith(start)&&/^\d\d\.(sql|python)\.(scratch|sample\.\d|call)$/.test(k.slice(start.length))){
        data[k.slice(start.length)]=localStorage.getItem(k);
      }
    }
  }catch(_){/* Export synced fields even when storage is unavailable. */}
  return data;
}
async function disconnect(){
  if(!pair||closing)return;
  if(summary().pending)await flush('manual');
  const clean=!volatile&&!working&&!summary().pending;
  if(clean&&Object.keys(localPractice()).length&&!confirm('Signing out clears local walkthroughs, scratch code and custom inputs. Cancel and choose Export progress to keep a copy. Sign out now?'))return;
  if(!clean&&!confirm('Some work has not synced. Sign out and keep it on this browser for your next sign-in?'))return;
  closing=true;
  try{await accountRequest('logout',pair)}
  catch(_){
    if(!confirm('The companion is offline. Sign out in this browser now? Use --forget on the companion to revoke all device grants.')){
      closing=false;return;
    }
  }
  leave(clean);
}
function snapshot(){
  return JSON.stringify({version:1,exported:new Date().toISOString(),fields:[...items.values()],practice:localPractice()},null,2);
}
function classicSave(key,auto){
  try{
    const v=localStorage.getItem(classic[key]);
    if(v===null)return;
    const known=items.get(storageKey('classic',key));
    // A different device may have advanced its copy. Never silently replace
    // that backup with a fresh browser's empty course or an older tab.
    if(known && !known.dirty && known.value!==null && known.value!==v &&
        known.value!==loadedClassic[key]){
      put({day:'classic',key,value:v,base:loadedClassic[key]??null,dirty:true,conflict:known.value});
      status('Resolve conflicting edits','conflict');
    }else set('classic',key,v,auto);
    loadedClassic[key]=v;
  }catch(_){volatile=true;status('Could not save locally','error')}
}
window.PracticeSync={ready:connect(),classicKey:k=>classic[k],padKey:k=>prefix+'pad.'+k,get,set,flush,resolve,summary,disconnect,snapshot,link:day=>linkMap[day]};
window.addEventListener('storage',e=>{
  if(e.key===authKey||e.key===null){
    closing=true;pair=null;location.replace(location.pathname);return;
  }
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
})();
