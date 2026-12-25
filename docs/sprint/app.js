(async function(){
'use strict';
const $ = id=>document.getElementById(id);
const sync=window.PracticeSync;
await sync.ready;
const make=(tag,text,cls)=>{
  const el=document.createElement(tag);
  if(text!==undefined)el.textContent=text;
  if(cls)el.className=cls;
  return el;
};
const button=(name,fn,cls)=>{const b=make('button',name,cls);b.type='button';b.onclick=fn;return b};
const detail=(summary,...body)=>{
  const node=make('details');node.append(make('summary',summary),...body);
  return node;
};
const blocks=['Recall','SQL','Python','Design','Project','Debrief'];
const durations=[20,45,45,40,35,15];
const checks=['sqlDone','pythonDone','designDone','projectDone'];
let lessons;
try{
  lessons=await (await fetch('lessons.json')).json();
  if(lessons.length!==30)throw Error();
}catch(_){
  $('topic').textContent='Could not load the 30 sessions';
  $('panel').textContent='Open the published site or run python3 sync/start.py --local in the DE folder, then reload.';
  return;
}
const params=new URLSearchParams(location.search);
let cursor=Number(params.get('day'))-1;
const explicitDay=!!lessons[cursor];
const openDay=()=>{const i=lessons.findIndex(l=>sync.get(l.day,'progress')!=='Done');return i<0?29:i};
let block=0,filter='all',touched=explicitDay,firstLoad=true,run=0,end=0,left=0,toastTimer;
function resume(){
  const saved=/^(0[1-9]|[12]\d|30):([0-5])$/.exec(sync.get('resume','location')||'');
  if(!explicitDay)cursor=saved?Number(saved[1])-1:openDay();
  block=saved&&cursor===Number(saved[1])-1?Number(saved[2]):0;
  if(explicitDay&&/^[0-5]$/.test(params.get('block')||''))block=Number(params.get('block'));
}
resume();
function remember(){sync.set('resume','location',lessons[cursor].day+':'+block)}
const lesson=()=>lessons[cursor],get=k=>sync.get(lesson().day,k);
function toast(text){
  $('toast').textContent=text;$('toast').hidden=false;
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,3500);
}
function edit(key,value,checkpoint=false){
  touched=true;
  remember();
  if(key!=='progress'&&key!=='planned'&&get('progress')==='Ready')sync.set(lesson().day,'progress','In progress');
  sync.set(lesson().day,key,value,checkpoint);
  paint();
}
function select(i,b=0){
  if(!lessons[i]||b<0||b>5)return;
  touched=true;cursor=i;block=b;
  remember();
  history.replaceState(null,'','?day='+lesson().day+'&block='+block);
  render();window.scrollTo(0,0);
}
function rail(){
  const current=lesson().day;
  const today=new Date(), ymd=new Date(today.getTime()-today.getTimezoneOffset()*60000).toISOString().slice(0,10);
  const number=lessons.filter(x=>sync.get(x.day,'progress')==='Done').length;
  $('meter').value=number;$('done').textContent=number+' of 30 complete';$('count').textContent=Math.round(number*100/30)+'%';
  const nav=$('sessions'), pos=nav.scrollTop;
  nav.replaceChildren();
  for(const [i,l] of lessons.entries()){
    if(filter==='mock'&&l.round!=='Mock')continue;
    if(filter==='due'&&(!sync.get(l.day,'retry')||sync.get(l.day,'retry')>ymd))continue;
    let b=button('',()=>select(i),'session'), progress=sync.get(l.day,'progress');
    b.setAttribute('aria-current',String(current===l.day));
    b.setAttribute('aria-label','Day '+l.day+' '+l.title+', '+progress);
    b.append(make('span',l.day),make('div',l.title),make('i',progress==='Done'?'✓':progress==='In progress'?'◐':'○'));
    nav.append(b);
  }
  if(!nav.childNodes.length)nav.append(make('p','No retries due. Set a retry date in Debrief.','note'));
  nav.scrollTop=pos;
}
function paint(){
  const status=get('progress');
  $('progress').value=status;
  if($('finish'))$('finish').disabled=status==='Done';
  $('checkpointCount').textContent=checks.filter(get).length+' / 4 checkpoints';
  const url=sync.link(lesson().day);
  $('notion').hidden=!url;
  if(url)$('notion').href=url;
  rail();
  Array.from($('steps').children).forEach((button,i)=>{
    const checked=checks[i-1]&&get(checks[i-1]);
    button.firstChild.textContent=(checked?'✓ ':'')+blocks[i];
    button.setAttribute('aria-pressed',String(i===block));
  });
}
function showStatus(){
  const info=sync.summary();
  $('dot').dataset.mode=info.mode;
  $('account').textContent=info.login?'@'+info.login:'Sign in';
  $('status').textContent=info.message;
  $('signedAs').textContent=info.login?'Signed in as @'+info.login:'Sign in on this device';
  $('trust').hidden=!info.login;
  $('pending').textContent=info.pending?(info.pending+' pending '+(info.pending===1?'change':'changes')):(info.paired?'Auto-sync every 5 min':'Local saves on');
  $('syncInfo').textContent=info.message+(info.paired&&info.lastCommit?' · Latest commit '+info.lastCommit.slice(0,8):'');
  $('disconnect').hidden=$('now').hidden=!info.paired;
  const box=$('conflict');
  box.hidden=!info.conflicts.length;box.replaceChildren();
  for(const c of info.conflicts){
    const d=make('div');
    const describe=v=>v===null?'empty':String(v);
    d.append(make('b',(c.day==='classic'?'84-day course':'Day '+c.day)+' · '+c.key+' changed in two places.'),
        detail('Compare edits',make('pre','This browser\n'+describe(c.value)+'\n\nRemote\n'+describe(c.conflict))));
    const actions=make('div',undefined,'flex');
    actions.append(button('Keep mine',()=>sync.resolve(c.day,c.key,true)),button('Use remote',()=>sync.resolve(c.day,c.key,false)));
    d.append(actions);box.append(d);
  }
}
function note(label,key,hint,rows=4){
  const input=make('textarea');input.placeholder=hint;input.value=get(key);input.rows=rows;input.maxLength=key==='miss'?2000:100000;
  input.dataset.key=key;input.oninput=()=>edit(key,input.value);
  const w=make('label',label);w.append(input);return w;
}
function field(label,key,values){
  const w=make('label',label),e=make(values?'select':'input');e.dataset.key=key;
  if(values){e.add(new Option('Unscored',''));values.forEach(v=>e.add(new Option(String(v),String(v))))}
  else e.type='date';
  e.value=get(key)??'';
  e.onchange=()=>edit(key,e.value===''?null:values?Number(e.value):e.value,false);
  w.append(e);return w;
}
function box(key,label){
  const tick=make('input');tick.type='checkbox';tick.checked=get(key);tick.dataset.key=key;
  tick.onchange=()=>edit(key,tick.checked,true);
  const w=make('label',undefined,'check');w.append(tick,document.createTextNode(label));return w;
}
const panel=$('panel');
function timerTick(){
  if(end){left=Math.max(0,Math.ceil((end-Date.now())/1000));if(!left){end=0;toast('Time is up. Save your attempt before comparing.');$('start').textContent='Restart'}}
  if($('time'))$('time').textContent=String(Math.floor(left/60)).padStart(2,'0')+':'+String(left%60).padStart(2,'0');
}
setInterval(timerTick,500);
function title(t){
  left=durations[block]*60;end=0;
  const bar=make('div',undefined,'flex top');
  const timer=make('div',undefined,'timer'),clock=make('span');clock.id='time';
  const start=button('Start',()=>{
    touched=true;remember();
    if(end)end=0;
    else {if(!left)left=durations[block]*60;end=Date.now()+1000*left}
    start.textContent=end?'Pause':'Resume';timerTick();
  });
  start.id='start';timer.append(clock,start);bar.append(make('h2',t),timer);panel.append(bar);timerTick();
}
function coding(kind){
  const l=lesson(), ex=l[kind], key=kind+'Code',done=kind+'Done',sql=kind==='sql';
  title(ex.title);
  panel.append(make('p',ex.prompt,'prompt'));
  if(sql)panel.append(detail('Schema & sample rows',make('pre',ex.setup)));
  const editor=note(sql?'SQLite query':'Python 3',''+key,sql?'Write your SELECT here…':'Implement solve…',11);
  const text=editor.querySelector('textarea');text.className='editor';text.spellcheck=false;
  if(!get(key)&&!sql)text.value=ex.starter;
  const output=make('div',undefined,'result');output.hidden=true;output.setAttribute('role','status');
  text.clearResult=()=>{output.hidden=true;output.classList.remove('good');output.replaceChildren()};
  text.addEventListener('input',text.clearResult);
  const show=msg=>{output.hidden=false;output.replaceChildren(make('pre',msg))};
  const actions=make('div',undefined,'flex gap');
  const stop=button('Stop',()=>window.SprintRunner.stop());stop.hidden=true;
  const start=button('Run checks',async()=>{
    const id=++run,src=text.value;
    touched=true;remember();
    output.className='result';start.disabled=true;stop.hidden=false;
    const verdict=await window.SprintRunner.run(kind,ex,src,show);
    if(id!==run)return;
    start.disabled=false;stop.hidden=true;
    if(text.value!==src){show('Your answer changed during the run. Check the new version.');return}
    show(verdict.message);
    if(verdict.ok){
      output.classList.add('good');
      edit(done,true,true);
      sync.set(l.day,key,src,true);
      const tick=panel.querySelector('input[type="checkbox"]');tick.checked=true;
    }
  },'primary');
  text.onkeydown=e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey)){e.preventDefault();start.click()}};
  actions.append(start,stop,make('small','Runs in your browser · Ctrl/⌘ + Enter'));
  panel.append(editor,actions,output,box(done,'Checkpoint reached · Run checks again after editing'),
    make('p',sql?'':'Take a ten-minute break after this round.','note'),
    detail('One hint',make('p',ex.hint)),
    detail('Compare after your attempt',make('pre',ex.solution),make('p',ex.why),make('pre',sql?JSON.stringify(ex.expected):ex.tests)));
}
function recall(l){
  title('Start from memory');
  const prior=[1,3,7,21].filter(g=>cursor>=g);
  panel.append(make('p',l.question,'prompt'),note('Your explanation','recallNotes','Give a rule, a counterexample and a way to verify it.'),
    detail('Check your explanation',make('p',l.answer)));
  if(prior.length)panel.append(make('h3','Spaced review'));
  for(const gap of prior){
    const prev=lessons[cursor-gap];
    const [q,a,label]=gap===1?[prev.question,prev.answer,'Explain']:gap===3?[prev.sql.prompt,prev.sql.why,'SQL']:gap===7?[prev.python.prompt,prev.python.why,'Python']:[prev.design+' '+prev.twist,prev.twistKey,'Design'];
    const d=detail('Day '+prev.day+' · '+label+' from '+gap+' day'+(gap===1?'':'s')+' ago',make('p',q));
    if(gap===3)d.append(make('pre',prev.sql.setup));
    d.append(detail('Answer',make('p',a)));panel.append(d);
  }
  panel.append(make('p','Speak first. Then rebuild the solution in the next block with the answer closed.','note'));
}
function debrief(l){
  title('Review the session');
  const grid=make('div',undefined,'grid');
  grid.append(field('Planned date','planned'),field('Retry on','retry'),field('Cold score · out of 5','coldScore',[1,2,3,4,5]));
  if(l.round==='Mock')grid.append(field('Mock score · out of 12','mockScore',Array.from({length:13},(_,i)=>i)));
  panel.append(grid,make('p','1 blank · 2 needed help · 3 slow · 4 fluent · 5 able to teach it. Score your weakest round.','note'));
  if(l.round==='Mock')panel.append(make('p','Score SQL, Python, modeling, design, recovery and communication from 0 to 2 each. Give 2 for a correct independent answer.'));
  panel.append(note('What did you miss?','miss','I thought … The failing input was … Next time I will …'),
    detail('Optional fourth hour',make('p',l.stretch)));
  const mark=button('Finish session & save',()=>{
    edit('progress','Done',true);sync.flush('manual');toast('Session marked done.');render();
  },'primary');
  mark.id='finish';panel.append(mark);
}
function render(){
  run++;window.SprintRunner.stop();panel.replaceChildren();
  const l=lesson();$('jump').value=cursor;
  $('eyebrow').textContent='Day '+l.day+' / 30   ·   '+(cursor<7?'Fundamentals':cursor<14?'Business state':cursor<21?'Recovery':cursor<27?'Scale & cost':'Final interviews');
  $('topic').textContent=l.title;
  $('type').textContent=({LLD:'Low-level design',HLD:'High-level design',Mock:'Mock interview'})[l.round];
  $('prev').disabled=!cursor;$('next').disabled=cursor===29;
  $('back').disabled=!block;
  $('forward').textContent=block===5?(cursor===29?'Save progress':'Next day →'):'Next · '+blocks[block+1]+' →';
  if(block===0)recall(l);
  if(block===1||block===2)coding(block===1?'sql':'python');
  if(block===3){
    title('Defend the design');
    panel.append(make('p',l.design,'prompt'),note('Decision and trade-off','designNotes','Clarify the contract. Trace one request and one failure.',6),
      detail('Interviewer follow-up · open at minute 25',make('p',l.twist)),detail('Compare your reasoning',make('p',l.designKey),make('p',l.twistKey)),
      box('designDone','I handled the changed requirement'));
  }
  if(block===4){
    title('The refund that passed validation');
    const lab=make('a','Download the practice lab ↓');lab.href='refund-lab.zip';lab.target='_blank';lab.rel='noreferrer';
    panel.append(make('p',l.project,'prompt'),lab,note('Evidence and observations','projectNotes','Record the smallest failing input, your fix and the observed result.',6),
      box('projectDone','I saved evidence for this step'));
  }
  if(block===5)debrief(l);
  paint();showStatus();
  const active=$('sessions').querySelector('[aria-current=true]');
  if(active)$('sessions').scrollTop=Math.max(0,active.offsetTop-$('sessions').offsetTop-120);
  const selected=$('steps').children[block];
  $('steps').scrollLeft=selected.offsetLeft-$('steps').offsetLeft-24;
}
lessons.forEach((l,i)=>$('jump').add(new Option(l.day+' · '+l.title,i)));
blocks.forEach((label,i)=>{const b=button('',()=>select(cursor,i));b.append(make('span',label),make('small',durations[i]+'m'));$('steps').append(b)});
$('prev').onclick=()=>select(cursor-1);$('next').onclick=()=>select(cursor+1);$('jump').onchange=e=>select(+e.target.value);
$('progress').onchange=e=>edit('progress',e.target.value,true);
$('back').onclick=()=>select(cursor,block-1);
$('forward').onclick=()=>{if(block<5)select(cursor,block+1);else{sync.flush('manual');if(cursor<29)select(cursor+1)}};
$('filters').onclick=e=>{
  if(!e.target.dataset.filter)return;
  filter=e.target.dataset.filter;
  for(const b of $('filters').children)b.setAttribute('aria-pressed',String(b===e.target));
  rail();
};
$('connect').onclick=()=>{$('setup').open=!sync.summary().paired;$('settings').showModal()};
$('dismiss').onclick=()=>$('settings').close();
$('disconnect').onclick=async()=>{await sync.disconnect();$('settings').close()};
$('now').onclick=$('save').onclick=async()=>{
  await sync.flush('manual');
  const s=sync.summary();toast(s.paired||s.mode==='error'?s.message:'Saved here. Keep a paired tab open to sync.');
};
$('export').onclick=()=>{
  const link=make('a');link.download='interview-progress.json';
  link.href=URL.createObjectURL(new Blob([sync.snapshot()],{type:'application/json'}));link.click();setTimeout(()=>URL.revokeObjectURL(link.href),2000);
};
window.addEventListener('practice:status',showStatus);
window.addEventListener('practice:refresh',()=>{
  if(firstLoad&&!touched){resume();render()}
  firstLoad=false;
  panel.querySelectorAll('[data-key]').forEach(el=>{
    const k=el.dataset.key;
    if(el.type==='checkbox')el.checked=!!get(k);
    else{
      const value=get(k)??'';
      const display=k==='pythonCode'&&!value&&document.activeElement!==el?lesson().python.starter:String(value);
      if(el.value!==display && !(k==='pythonCode'&&!value&&el.value===lesson().python.starter)){
        el.value=display;
        if(el.clearResult)el.clearResult();
      }
    }
  });
  paint();showStatus();
});
render();
})();
