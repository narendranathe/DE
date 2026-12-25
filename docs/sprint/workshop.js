/* Daily SQL and Python practice. Examples, experiments and graded drafts have
   separate editors. Only the graded draft and the session pointer sync. */
(function(){
'use strict';
const make=(tag,text,cls)=>{
  const el=document.createElement(tag);
  if(text!==undefined)el.textContent=text;
  if(cls)el.className=cls;
  return el;
};
function btn(name,action,cls){
  const el=make('button',name,cls);
  el.type='button';el.onclick=action;
  return el;
}
function press(el,active){el.setAttribute('aria-pressed',String(active))}
function editorOptions(input){
  input.spellcheck=false;
  input.autocomplete='off';
  input.setAttribute('autocorrect','off');
  input.setAttribute('autocapitalize','off');
}
const dictionaries={};
const ready=Promise.all(['sql-guides','python-guides','samples'].map(async name=>{
  try{
    const resp=await fetch(name+'.json');
    if(resp.ok)dictionaries[name]=await resp.json();
  }catch(_){/* The challenge still works if the examples are unavailable. */}
}));
const keywords={
  sql:new Set(('SELECT DISTINCT WITH RECURSIVE AS FROM WHERE GROUP BY ORDER HAVING LEFT RIGHT INNER FULL OUTER JOIN UNION ALL INTERSECT EXCEPT ON IN NOT AND OR NULL IS TRUE FALSE LIKE BETWEEN CASE WHEN THEN ELSE END ASC DESC LIMIT OFFSET OVER PARTITION ROWS RANGE UNBOUNDED PRECEDING FOLLOWING CURRENT ROW VALUES FILTER EXISTS CROSS CAST USING COLLATE').split(' ')),
  python:new Set(('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield').split(' '))
};
function colorLine(node,source,kind){
  const pattern=kind==='python'?/(#.*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*)/g
    :/(--.*|"(?:[^"]|"")*"|'(?:[^']|'')*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*)/g;
  let at=0;
  for(const match of source.matchAll(pattern)){
    const token=match[0], end=match.index+token.length;
    const type=/^(#|--)/.test(token)?'comment':/^['"]/.test(token)?'string':/^\d/.test(token)?'number':
      keywords[kind].has(kind==='sql'?token.toUpperCase():token)?'keyword':/^\s*\(/.test(source.slice(end))?'function':'';
    if(!type)continue;
    node.append(source.slice(at,match.index),make('span',token,'ink-'+type));
    at=end;
  }
  node.append(source.slice(at));
}
// The textarea remains the editable, selectable source of truth. The layer
// underneath is purely visual. All learner strings are inserted as text.
function codePad(input,kind,run){
  const wrap=make('div',undefined,'codepad'), code=make('div',undefined,'syntax'),
    gutter=make('div',undefined,'gutter'), lines=make('div'), numbers=make('div');
  code.setAttribute('aria-hidden','true');gutter.setAttribute('aria-hidden','true');
  input.className='pad-input';input.wrap='off';editorOptions(input);
  input.setAttribute('aria-keyshortcuts','Control+Enter Meta+Enter');
  code.append(lines);gutter.append(numbers);wrap.append(gutter,code,input);
  let active=0,escape=false;
  const align=()=>{
    lines.style.transform='translate('+(-input.scrollLeft)+'px,'+(-input.scrollTop)+'px)';
    numbers.style.transform='translateY('+(-input.scrollTop)+'px)';
  };
  function refresh(){
    const all=input.value.split('\n');
    active=0;
    lines.replaceChildren();numbers.replaceChildren();
    const simple=input.value.length>18000||all.length>600;
    wrap.classList.toggle('plain',simple);
    if(!simple)all.forEach((s,i)=>{
      const line=make('div');
      colorLine(line,s,kind);lines.append(line);
      numbers.append(make('div',i+1));
    });
    align();
  }
  input.addEventListener('input',refresh);input.addEventListener('scroll',align);
  input.onkeydown=e=>{
    if(e.isComposing)return;
    if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();run();return}
    const free=escape;escape=e.key==='Escape';
    if(free||e.ctrlKey||e.metaKey||e.altKey)return;
    const start=input.selectionStart, end=input.selectionEnd;
    const before=input.value.slice(0,start).split('\n').pop();
    let insert=null;
    if(e.key==='Tab'&&!e.shiftKey)insert=' '.repeat(4-before.length%4);
    if(e.key==='Enter'&&kind==='python'){
      const indent=before.match(/^\s*/)[0]+(before.trimEnd().endsWith(':')?'    ':'');
      if(indent)insert='\n'+indent;
    }
    if(insert===null)return;
    e.preventDefault();
    if(input.value.length-end+start+insert.length>input.maxLength)return;
    if(!document.execCommand('insertText',false,insert)){
      input.setRangeText(insert,start,end,'end');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    }
  };
  function highlight(n){
    for(const group of [lines,numbers]){
      group.children[active-1]?.classList.remove('hot-line');
      group.children[n-1]?.classList.add('hot-line');
    }
    active=n;
    if(!n)return;
    const h=parseFloat(getComputedStyle(input).lineHeight), top=(n-1)*h;
    if(top<input.scrollTop||top+2*h>input.scrollTop+input.clientHeight)
      input.scrollTop=Math.max(0,top-2*h);
    align();
  }
  refresh();
  return {wrap,refresh,highlight};
}
function tabular(data,title){
  const view=make('div',undefined,'result-grid');
  const t=make('table'),head=t.createTHead().insertRow(),body=t.createTBody();
  t.setAttribute('aria-label',title);
  for(const col of data.columns){const th=make('th',col);th.scope='col';head.append(th)}
  for(const row of data.rows){
    const tr=body.insertRow();
    for(const value of row){
      const td=tr.insertCell();
      td.textContent=value===null?'NULL':value===''?"''":String(value);
      if(value===null)td.className='null-value';
      if(typeof value==='number')td.className='numeric';
    }
  }
  view.append(t);view.tabIndex=0;
  if(!data.rows.length)view.append(make('p','No rows matched. Check the filters and join conditions.','quiet'));
  return view;
}
function dataTabs(container,tables,results){
  const nav=make('div',undefined,'source-tabs'), body=make('div',undefined,'data-body');
  nav.setAttribute('aria-label','Tables and results');
  const list=[...results,...tables];
  if(!list.length){container.replaceChildren(make('p','Open the schema below for the sample data.','quiet'));return}
  function select(index){
    const current=list[index];
    [...nav.children].forEach((b,i)=>press(b,i===index));
    body.replaceChildren(tabular(current,current.name));
    const unit=current.rows.length===1?' row':' rows';
    const info=make('div',current.rows.length+unit+(current.truncated?' shown · preview limited':'')+' · '+current.columns.length+' columns','data-info');
    if(index===0&&results.length===2&&!results.some(r=>r.truncated)){
      const diff=results[0].rows.length-results[1].rows.length;
      info.append(make('strong',diff===0?'Same row count':(diff>0?'+':'')+diff+' vs previous'));
    }
    body.append(info);
  }
  list.forEach((t,i)=>nav.append(btn(t.name,()=>select(i))));
  container.replaceChildren(nav,body);select(0);
}

function tracePanel(container,pad,result,callLine){
  let index=0, playTimer=0;
  const frames=make('div',undefined,'frames'), timeline=make('div',undefined,'timeline');
  const code=make('div',undefined,'trace-line'), out=make('pre',undefined,'trace-output');
  const caption=make('div',undefined,'trace-caption'), count=make('b'), slider=make('input');
  const trace=result.trace;
  slider.type='range';slider.min='0';slider.max=trace.length-1;
  slider.setAttribute('aria-label','Execution step');
  const back=btn('Back',()=>move(index-1)), next=btn('Step →',()=>move(index+1),'primary');
  const end=btn('Last',()=>move(trace.length-1));
  const play=btn('Play',toggle),speed=make('select');
  speed.setAttribute('aria-label','Playback speed');
  for(const [name,ms] of [['0.5×',1800],['1×',900],['2×',450],['4×',225]])speed.add(new Option(name,ms));
  speed.value='900';
  function pause(){clearInterval(playTimer);playTimer=0;play.textContent='Play'}
  function toggle(){
    if(playTimer){pause();return}
    if(index===trace.length-1)show(0);
    play.textContent='Pause';
    playTimer=setInterval(()=>{if(!container.isConnected){pause();return}show(index+1)},Number(speed.value));
  }
  function move(n){pause();show(n)}
  function show(n){
    index=Math.min(trace.length-1,Math.max(0,n));
    if(index===trace.length-1)pause();
    const event=trace[index], before=trace[index-1];
    slider.value=index;
    count.textContent=(index+1)+' / '+trace.length;
    back.disabled=index===0;next.disabled=end.disabled=index===trace.length-1;
    const done=event.event==='done', lineno=event.line;
    pad.highlight(done||lineno>=callLine?0:lineno);
    const label=lineno>=callLine?'Sample call':'Line '+lineno;
    const why={line:'runs next',call:'function entered',return:'returned '+(event.result??'None'),exception:event.result||'exception'};
    code.textContent=done?'Finished':label+' · '+(why[event.event]||event.event);
    frames.replaceChildren();
    for(let i=event.frames.length-1;i>=0;i--){
      const frame=event.frames[i], previous=before?.frames[i];
      const card=make('section',undefined,'frame');
      card.append(make('h4',frame.name==='module'||frame.name==='<module>'?'Global variables':frame.name+'()'));
      const vars=Object.entries(frame.locals);
      if(!vars.length)card.append(make('small',i?'No local variables yet.':'No assignments yet.'));
      for(const [key,value] of vars){
        const row=make('div',undefined,'variable');
        const old=previous?.name===frame.name?previous.locals[key]:undefined;
        if(old!==value)row.classList.add('changed');
        row.append(make('b',key),make('code',String(value)));
        if(old!==undefined&&old!==value)row.append(make('small','was '+String(old)));
        card.append(row);
      }
      frames.append(card);
    }
    out.textContent=event.output||'No output yet';
    out.classList.toggle('empty',!event.output);
    out.scrollTop=out.scrollHeight;
  }
  speed.onchange=()=>{if(playTimer){pause();toggle()}};
  slider.oninput=()=>move(+slider.value);
  caption.append(count,slider,speed);
  const buttons=make('div',undefined,'trace-buttons');buttons.append(back,play,next,end);
  timeline.append(caption,buttons,code);
  code.setAttribute('aria-live','polite');
  container.replaceChildren(timeline,frames,make('h4','Output'),out);
  if(result.truncated)container.append(make('p','Preview limited. Try a smaller input.','quiet'));
  if(result.truncated||!result.ok){
    const final=make('details');final.append(make('summary','Final output and diagnostics'),make('pre',[result.output,result.message].filter(Boolean).join('\n')));
    container.append(final);
  }
  show(0);return pause;
}

function open(config){
  const {host,lesson,kind,note,box,detail,remember,passed,toast}=config;
  const day=lesson.day, isSQL=kind==='sql', task=lesson[kind], sync=window.PracticeSync;
  const codeKey=kind+'Code', doneKey=kind+'Done';
  const guide=dictionaries[kind+'-guides']?.[day],sample=dictionaries.samples?.[day];
  const stages=isSQL?guide?.steps:[guide], tables=sample?.tables||[];
  const prefix=sync.padKey(day+'.'+kind+'.');
  let warned=false;
  function recall(k,defaultValue){
    try{return localStorage.getItem(prefix+k)??defaultValue}catch(_){return defaultValue}
  }
  function save(k,v){
    try{localStorage.setItem(prefix+k,String(v))}
    catch(_){if(!warned)toast('Local storage unavailable. Copy your experiment before leaving.');warned=true}
  }
  let stage=Number(recall('step',0));
  if(!Number.isInteger(stage)||!stages?.[stage])stage=0;
  const params=new URLSearchParams(location.search);
  let view=params.get('mode')||recall('mode',sync.get(day,codeKey)||sync.get(day,doneKey)||lesson.round==='Mock'?'challenge':'learn');
  if(!['learn','challenge','pad'].includes(view)||(!guide&&view==='learn'))view='challenge';
  const shell=make('div',undefined,'workshop'), nav=make('div',undefined,'work-nav'),
        choices=make('div',undefined,'work-modes'), body=make('div',undefined,'work-body');
  host.append(shell);shell.append(nav,body);
  let serial=0,pause=()=>{},active=null,previousQuery=null;
  function clear(){
    serial++;pause();pause=()=>{};window.SprintRunner.stop();
    if(active){active.stop.hidden=true;active.buttons.forEach(b=>b.disabled=false)}
  }
  function focus(){
    const wide=document.body.classList.toggle('wide-pad');
    expand.textContent=wide?'Exit focus':'Focus mode';
    expand.setAttribute('aria-pressed',String(wide));
    host.scrollIntoView({block:'start'});
  }
  const expand=btn('Focus mode',focus,'expand-pad');
  nav.append(choices,expand);
  for(const [mode,label] of [['learn','Walkthrough'],['pad','Scratchpad'],['challenge','Challenge']]){
    const b=btn(label,()=>switchView(mode));
    b.dataset.mode=mode;
    if(mode==='learn'&&!guide){b.disabled=true;b.title='Reload to fetch the examples'}
    choices.append(b);
  }
  function switchView(mode,toStage=stage){
    remember();save('mode',mode);save('step',toStage);
    view=mode;stage=toStage;
    const url=new URL(location.href);
    url.searchParams.set('day',day);url.searchParams.set('block',isSQL?1:2);
    url.searchParams.set('mode',mode);
    history.replaceState(null,'',url.pathname+url.search);
    draw();
    if(nav.getBoundingClientRect().top<0)nav.scrollIntoView({block:'start'});
  }
  function draw(){
    clear();active=null;body.replaceChildren();
    for(const b of choices.children)press(b,b.dataset.mode===view);
    const learn=view==='learn',challenge=view==='challenge',example=stages?.[stage];
    const localKey=learn?'sample.'+stage:'scratch';
    const defaultSource=learn?example.source:challenge?(isSQL?'':task.starter):'';
    if(learn){
      const intro=make('section',undefined,'guide-intro');
      intro.append(make('h3',guide.concept),make('p',guide.intro));
      body.append(intro);
      if(isSQL){
        const bar=make('div',undefined,'stage-tabs');
        stages.forEach((s,i)=>{
          const b=btn('',()=>switchView('learn',i));
          b.append(make('span',i+1),document.createTextNode(s.title));
          press(b,stage===i);bar.append(b);
        });
        body.append(bar);
      }
    }else if(challenge){
      body.append(make('p',task.prompt,'prompt'));
      if(isSQL)body.append(detail('Schema & sample rows',make('pre',task.setup)));
    }else{
      body.append(make('p',isSQL?'Try a read-only query on today’s tables. Compare two runs by switching between Result and Previous.':'Write a short script with a call or a print statement. Trace the lines, then try a different input.','pad-caption'));
    }
    const layout=make('div',undefined,'lab-split'), left=make('div',undefined,'work-left'),
      right=make('div',undefined,'work-right'), actions=make('div',undefined,'work-actions'),
      tag=make('div',undefined,'pad-label'), viz=make('div',undefined,'visuals'),
      output=make('div',undefined,'result');
    output.hidden=true;output.setAttribute('role','status');
    const call=make('textarea'), samplePicker=make('select');
    let source;
    if(challenge){
      source=note(isSQL?'SQLite query':'Python 3',codeKey,isSQL?'Write a SELECT query…':'Implement solve…').querySelector('textarea');
      if(!source.value)source.value=defaultSource;
    }else{
      source=make('textarea');source.maxLength=30000;
      source.value=recall(localKey,defaultSource);
      source.placeholder=isSQL?'SELECT …':'Write Python here…';
    }
    source.setAttribute('aria-label',challenge?(isSQL?'SQLite query':'Python 3'):learn?'Example code':'Scratch code');
    const pad=codePad(source,kind,()=>execute(false));
    const reset=btn(learn?'Reset example':challenge?'Start over':'Clear',()=>{
      if(source.value!==defaultSource&&!confirm('Replace this editor’s contents?'))return;
      source.value=defaultSource;source.dispatchEvent(new Event('input',{bubbles:true}));
      source.focus();
    });
    tag.append(make('span',isSQL?'SQLite':'Python 3'),make('small',learn?'Editable example':challenge?'Your answer':'Free practice'),reset);
    const run=btn(isSQL?'Run query':'Trace code',()=>execute(false),challenge?'':'primary');
    const stop=btn('Stop',()=>window.SprintRunner.stop(),'stop-code');stop.hidden=true;
    const check=btn('Run checks',()=>execute(true),'primary');
    actions.append(run);
    if(challenge)actions.append(check);
    actions.append(stop);
    const shortcut=make('small','⌘ / Ctrl + Enter');
    shortcut.title='Run the editor. Press Escape then Tab to leave the editor.';
    actions.append(shortcut);
    left.append(tag,pad.wrap);
    if(challenge&&!isSQL&&sample?.calls?.length){
      const sampleBar=make('div',undefined,'test-call');
      samplePicker.setAttribute('aria-label','Test input');
      sample.calls.forEach((_,i)=>samplePicker.add(new Option('Input '+(i+1),String(i))));
      call.rows=2;call.maxLength=2000;editorOptions(call);
      call.value=recall('call',sample.calls[0]);call.setAttribute('aria-label','Run after your code');
      samplePicker.add(new Option('Custom','custom'));
      const pick=()=>{const n=sample.calls.indexOf(call.value);samplePicker.value=n<0?'custom':String(n)};
      pick();
      samplePicker.onchange=()=>{
        if(samplePicker.value==='custom'){call.focus();call.select();return}
        call.value=sample.calls[Number(samplePicker.value)];call.dispatchEvent(new Event('input'));
      };
      call.oninput=()=>{save('call',call.value);pick();invalidate()};
      sampleBar.append(make('b','Trace with'),samplePicker,call);
      left.append(sampleBar);
    }
    left.append(actions);
    const inspect=make('div',undefined,'inspector');
    inspect.append(viz);
    right.append(inspect);
    layout.append(left,right);
    let results=isSQL&&learn&&previousQuery?[{...previousQuery,name:'Previous'}]:[],revision=0;
    active={stop,buttons:[run,check]};
    function prompt(){
      if(isSQL)dataTabs(viz,tables,results);
      else{
        const blank=make('div',undefined,'trace-empty');
        blank.append(make('h4','Execution'),make('p',challenge?'Use Trace code to follow your function with the input shown. Use Run checks to test your answer.':'Trace code to step through each line. Watch variables change and follow calls as they happen.'));
        viz.replaceChildren(blank);
      }
    }
    prompt();
    function message(text,cls=''){
      output.className='result '+cls;output.hidden=false;output.replaceChildren(make('pre',text));
    }
    let prediction,choiceButtons,feedback;
    function drawQuestion(){
      if(!learn)return;
      const modified=source.value!==example.source;
      if(prediction.dataset.changed===String(modified))return;
      prediction.dataset.changed=String(modified);
      if(modified){
        prediction.replaceChildren(make('b','Your variation'),make('p','Predict how the result will change, then run it. Reset the example to try the original question.'));
        return;
      }
      const q=make('div',undefined,'guess-title');
      q.append(make('span','Predict','label'),make('strong',example.question));
      choiceButtons=make('div',undefined,'guess-options');
      feedback=make('div',undefined,'guess-feedback');
      feedback.hidden=true;feedback.setAttribute('role','status');
      prediction.replaceChildren(q,choiceButtons,feedback);
      const choose=i=>{
        remember();
        const correct=i===example.correct;
        [...choiceButtons.children].forEach((b,j)=>{
          b.classList.toggle('correct',j===example.correct);
          b.classList.toggle('missed',!correct&&i===j);
          press(b,j===i);
        });
        feedback.replaceChildren(make('b',correct?'Correct. ':'Check the example. '),document.createTextNode(example.why+' '),
          btn('Try again',()=>{prediction.removeAttribute('data-changed');drawQuestion()},'retry-guess'));
        feedback.hidden=false;
      };
      example.choices.forEach((value,i)=>{
        const b=btn('',()=>choose(i));b.append(make('span',String.fromCharCode(65+i)),document.createTextNode(value));
        press(b,false);choiceButtons.append(b);
      });
    }
    if(learn){
      prediction=make('section',undefined,'prediction');drawQuestion();
      if(isSQL)body.append(prediction);
      else right.prepend(prediction);
    }
    body.append(layout,output);
    if(learn){
      const nextStage=isSQL&&stage+1<stages.length;
      const below=make('div',undefined,'lab-bottom');
      const tip=make('div');
      if(nextStage)tip.append(make('small','Run this query, then compare the next step.'));
      else tip.append(make('strong','Try a change. '),document.createTextNode(guide.experiment));
      const next=btn(nextStage?'Next query →':'Try the challenge →',()=>{
        if(nextStage)switchView('learn',stage+1);else switchView('challenge');
      },'lab-next');
      below.append(tip,next);body.append(below);
    }
    if(!challenge){
      const footer=make('div',undefined,'guide-foot');
      footer.append(make('small','Practice edits stay in this browser. Only the challenge counts toward completion.'));
      if(learn)footer.append(btn('Copy to scratchpad',()=>{
        const prev=recall('scratch','');
        if(prev&&prev!==source.value&&!confirm('Replace your scratch code with this example?'))return;
        save('scratch',source.value);switchView('pad');
      },'copy-pad'));
      body.append(footer);
      if(isSQL)body.append(detail('Schema & sample rows',make('pre',task.setup)));
    }else{
      body.append(box(doneKey,'Checkpoint reached · Run checks again after editing'),detail('One hint',make('p',task.hint)),
        detail('Compare after your attempt',make('pre',task.solution),make('p',task.why),make('pre',isSQL?JSON.stringify(task.expected):task.tests)));
      if(!isSQL)body.append(make('p','Take a ten-minute break after this round.','note'));
    }
    const hide=()=>{output.hidden=true;output.className='result';output.replaceChildren()};
    function invalidate(){
      clear();revision++;
      hide();pad.highlight(0);drawQuestion();
      if(learn&&!isSQL&&prediction.parentNode!==right)right.prepend(prediction);
      if(isSQL&&results.length){
        const prev=results[0];
        dataTabs(viz,tables,[{...prev,name:'Previous'}]);
      }else prompt();
    }
    source.clearResult=()=>{pad.refresh();invalidate()};
    source.addEventListener('input',()=>{
      if(!challenge){save(localKey,source.value);remember()}
      invalidate();
    });
    async function execute(grade){
      clear();hide();remember();
      const token=serial,rev=revision;
      let src=source.value;
      const status=msg=>{if(serial===token)message(msg,'busy')};
      const callLine=src.split('\n').length+1;
      if(!grade&&challenge&&!isSQL&&call.value)src+='\n'+call.value;
      if(!src.trim()){message('Write some code first.');return}
      stop.hidden=false;check.disabled=run.disabled=true;
      pad.highlight(0);
      if(!isSQL)viz.replaceChildren(make('p','Starting Python…','quiet'));
      const runner=window.SprintRunner;
      try{
        const result=grade?await runner.run(kind,task,src,status):await runner.explore(kind,task,src,status);
        if(serial!==token||revision!==rev||!body.isConnected)return;
        hide();
        if(grade){
          message(result.message,result.ok?'good':'');
          if(result.ok)passed(src);
          if(!isSQL)prompt();
        }else if(isSQL&&result.ok){
          if(learn)previousQuery=result;
          results=[{...result,name:'Result'},...results.slice(0,1).map(r=>({...r,name:'Previous'}))];
          dataTabs(viz,tables,results);
        }else if(!isSQL&&result.trace?.length){
          if(learn)body.insertBefore(prediction,output);
          pause=tracePanel(viz,pad,result,callLine);
          if(!result.ok)message(result.message);
        }else{
          if(!isSQL)prompt();
          message(result.message||'Could not run this example.');
        }
      }catch(error){
        if(serial===token){prompt();message('The runner could not start. Reload and try again.')}
      }finally{
        if(serial===token){stop.hidden=true;check.disabled=run.disabled=false}
      }
    }
  }
  draw();
  return ()=>{clear();document.body.classList.remove('wide-pad')};
}
window.Workshop={open,ready};
})();
