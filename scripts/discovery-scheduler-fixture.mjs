import {createElement} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {useDiscovery} from '../src/useDiscovery';

const result=document.querySelector('#result');
const log=text=>result.textContent+=text+'\n';
function check(ok,text){if(!ok)throw Error(text);log('UI_ASSERT '+text)}
// Virtual wall clock and timeout queue; real browser React lifecycle and IPC wrapper.
let now=1_000_000,id=0;
const timers=new Map();
Date.now=()=>now;
window.setTimeout=(fn,delay=0)=>{timers.set(++id,{fn,at:now+delay});return id};
window.clearTimeout=key=>timers.delete(key);
async function advance(ms=0){
 const until=now+ms;
 for(let i=0;i<200;i++){
  for(let n=0;n<12;n++)await Promise.resolve();
  const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
  if(!next||next[1].at>until){now=until;return}
  timers.delete(next[0]);now=next[1].at;next[1].fn();
 }
 throw Error('timer storm');
}
const group=peer=>({peer,dialog:{id:peer,protected:false},permission:'allowed',removed:false,subscribed:true,grantRevision:2});
const a=group('-1'),b=group('-2');
const rows=[a,b].map(g=>({...g,paused:false,indexPaused:true,cursor:null}));
const ticks=[],warnings=[],commits=[];
let reads=0,invalid=0,generation=1,phase='pages',resolveTick,active=0,peak=0;
const polls=[],stops=[],sessions=new Map();
let stateMode='',hintMode='',finishState,finishRead,finishStop,badHints=0;
async function hints(args){
 const {token,stop,account,generation,proxy}=args;
 const scope=[account,generation,proxy].join(':');
 if(Object.keys(args).sort().join()!=='account,generation,proxy,stop,token'||typeof stop!=='boolean'
  ||!/^([\da-f]{8})-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(token)
  ||(sessions.has(token)&&sessions.get(token)!==scope)||stops.includes(token))badHints++;
 if(stop){
  if(!sessions.has(token))badHints++;
  stops.push(token);
  if(hintMode==='hold')return new Promise(resolve=>finishStop=resolve);
  return [];
 }
 sessions.set(token,scope);polls.push({...args,at:now});
 if(hintMode==='hold')return new Promise(resolve=>finishRead=resolve);
 if(hintMode==='fail')throw Error('local read failure');
 if(hintMode==='burst')return [...Array(25).fill(a.peer),b.peer,'-01',-1,'1'];
 return [];
}
window.__TAURI_INTERNALS__={async invoke(cmd,args){
 if(cmd==='discovery_hints')return hints(args);
 if(cmd==='discovery_state'){
  reads++;
  const state=structuredClone({generation,groups:rows});
  if(stateMode==='hold')await new Promise(resolve=>finishState=resolve);
  if(stateMode==='fail')throw Error('state unavailable');
  return state;
 }
 if(cmd!=='discovery_tick'||args.proxy!=='fixture'){invalid++;throw Error('unexpected IPC')}
 const {account,peer}=args;
 ticks.push(`${account}:${peer}`);peak=Math.max(peak,++active);
 try{
  if(phase==='hold')return await new Promise(resolve=>resolveTick=resolve);
  if(phase==='wait')throw Error('平台等待，请稍后继续');
  if(phase==='fail')throw Error('temporary');
  if(phase==='pages'&&peer===a.peer){
   const page=commits.length+1;
   if(page===2&&!reopened)throw Error('before commit');
   if(page<=3){commits.push(page);rows[0].cursor=page===3?null:page;return page<3}
  }
  return false;
 }finally{active--}
}};
let reopened=false;
const root=createRoot(document.querySelector('#app'));
function Test({groups,account,folder='fixture-root',epoch=1,proxy='fixture'}){useDiscovery(account,folder,epoch,groups,proxy,msg=>warnings.push(msg));return null}
const render=(groups,account='1',options={})=>flushSync(()=>root.render(groups?createElement(Test,{groups,account,...options}):null));
function emit(type='discovery-hint',extra={}){window.dispatchEvent(new CustomEvent(type,{detail:{account:'1',generation:1,peer:a.peer,...extra}}))}
const burst=()=>{for(let i=0;i<25;i++)emit()};
async function run(){
 log('FIXTURE '+navigator.userAgent.match(/HeadlessChrome\/[\d.]+/)?.[0]);
 render([]);await advance(120000);
 render([{...a,subscribed:false},{...a,removed:true},{...a,permission:'unknown'},{...a,permission:'denied'},{...a,dialog:{id:a.peer,protected:true}}]);
 burst();emit('discovery-control');await advance(120000);
 check(!reads&&!ticks.length,'S3-1 empty, unsubscribed, removed, protected, denied and unknown: IPC=0');
 render([a],'1',{folder:' '});await advance(60000);
 check(!polls.length&&!stops.length&&!reads&&!ticks.length,'W1 empty or no directory: all IPC=0');
 render([a,b]);await advance(700);
 check(ticks.join()==='1:-1,1:-2,1:-1'&&warnings.length===1&&commits.join()==='1','S3-2 grant wake, RR A1 B1 A2-fail, durable pages=1');
 burst();await advance(14999);
 check(ticks.length===3,'S3-3 25 hints cannot bypass error delay');
 render(null);reopened=true;render([a]);await advance();burst();await advance(1500);
 check(commits.join()==='1,2,3'&&ticks.length===6&&peak===1,'S3-2 remount resumes A2 A3 then one head recheck; pages=1,2,3 peak=1');
 phase='normal';render([{...a,resources:99}]);emit('catalog-committed');emit(undefined,{account:'2'});emit(undefined,{generation:2});emit(undefined,{peer:b.peer});await advance(5000);
 check(ticks.length===6,'S3-1 wrong account, generation, peer, catalog and rerender ignored');
 burst();await advance(1000);check(ticks.length===7,'S3-2 25 new-message hints coalesce to one tick');
 emit(undefined,{kind:'version'});await advance();check(ticks.length===8,'S3-2 immediate version hint');
 await advance(59999);check(ticks.length===8,'S3-2 no early poll');await advance(1);check(ticks.length===9,'S3-2 periodic check at 60s');
 for(const action of ['resumeCatchUp','resumeSkip']){
  const count=ticks.length;
  rows[0].paused=true;emit('discovery-control',{action:'pause'});await advance();burst();await advance(65000);
  check(ticks.length===count,'S3-4 paused excludes poll and hints before '+action);
  rows[0].paused=false;emit('discovery-control',{action});await advance();check(ticks.length===count+1,'S3-4 index paused, subscription resumes '+action);
 }
 phase='wait';render([a,b]);await advance(350);const waiting=ticks.length;
 burst();emit(undefined,{peer:b.peer});await advance(59999);
 check(ticks.length===waiting&&warnings.at(-1).includes('平台'),'S3-3 wait blocks both peers for 60s');
 phase='normal';await advance(1000);check(ticks.length===waiting+2,'S3-3 both peers recover');
 phase='hold';emit();await advance(500);const held=ticks.length;
 render([], '2');resolveTick(true);await advance(90000);
 check(ticks.length===held,'S3-3 account switch discards late page');
 render([a]);await advance();render([{...a,subscribed:false}]);resolveTick(true);await advance(90000);
 check(ticks.length===held+1,'S3-3 revoked in-flight page never continues');
 const beforeInvalid=polls.length;
 phase='normal';rows[0].grantRevision=3;render([a]);await advance(70000);
 generation=2;rows[0].grantRevision=2;emit('discovery-control');await advance(70000);
 check(ticks.length===held+1,'S3-1 stale grant and generation fail closed');
 render(null);generation=1;rows[0].paused=true;render([a]);await advance(70000);
 check(ticks.length===held+1,'S3-4 initially paused remains stopped');
 check(polls.length===beforeInvalid,'W1 paused, stale grant or stale generation: no watch');
 render(null);rows[0].paused=false;rows[1].paused=true;
 stateMode='hold';render([a,b]);await advance(1000);
 check(polls.length===beforeInvalid,'W1 no read before state confirmation');
 stateMode='';finishState();await advance();
 const first=polls.at(-1),baseline=ticks.length;
 check(sessions.get(first.token)==='1:1:fixture'&&polls.length===beforeInvalid+1,'W1 exact scope starts after valid state');
 hintMode='burst';await advance(1999);
 check(polls.at(-1)===first&&ticks.length===baseline,'W2 no early read');
 await advance(1);
 check(polls.at(-1).at-first.at===2000&&ticks.length===baseline+1&&ticks.at(-1)==='1:-1','W2 IPC burst wakes only active peer immediately');
 phase='fail';await advance(2000);const failed=ticks.length;
 await advance(14999);check(ticks.length===failed&&failed===baseline+2,'W2 repeated IPC bursts respect page retry');
 phase='normal';await advance(1);check(ticks.length===failed+1,'W2 pending hint resumes at retry deadline');
 hintMode='fail';await advance(1000);const failedRead=polls.length;
 await advance(3999);check(polls.length===failedRead,'W2 local failure backs off');
 await advance(1);check(polls.length===failedRead+1,'W2 retry after 4s');
 await advance(55000);check(ticks.length===failed+2,'W2 failing hint IPC cannot starve 60s coverage');
 render(null);hintMode='hold';render([a]);await advance();
 const old=polls.at(-1),pending=polls.length;
 await advance(8000);check(polls.length===pending,'W3 stalled read stays single-flight');
 rows[0].paused=true;emit('discovery-control');
 check(stops.at(-1)===old.token,'W3 pause stops in-flight token synchronously');
 await advance();hintMode='';rows[0].paused=false;emit('discovery-control');await advance();
 const fresh=polls.at(-1).token,resumed=ticks.length;
 finishRead([a.peer]);finishStop([a.peer]);await advance(2000);
 check(fresh!==old.token&&polls.at(-1).token===fresh&&ticks.length===resumed,'W3 stale read and stop cannot touch replacement');
 render([]);check(stops.at(-1)===fresh&&!timers.size,'W3 last group removed stops and clears timers');
 render([a]);await advance(2000);const beforeSwitch=polls.at(-1).token;
 generation=2;render([a],'2',{epoch:2});await advance();const switched=polls.at(-1).token;
 check(stops.at(-1)===beforeSwitch&&sessions.get(switched)==='2:2:fixture','W3 identity and generation switch');
 stateMode='hold';render([a],'2',{epoch:2,proxy:'other'});await advance();
 check(stops.at(-1)===switched&&polls.at(-1).token===switched,'W3 proxy replacement releases before new confirmation');
 render(null);generation=1;stateMode='';finishState();await advance();
 check(!timers.size&&polls.at(-1).token===switched,'W4 detached late state ignored');
 render([a]);await advance();const good=polls.at(-1).token;
 stateMode='fail';render([a,b]);await advance();const closed=polls.length;
 burst();await advance(59999);
 check(stops.at(-1)===good&&polls.length===closed,'W4 failed state stops watch through retry interval');
 stateMode='';await advance(1);const renewed=polls.at(-1).token;
 check(good!==renewed,'W4 successful revalidation starts new token');
 stateMode='hold';await advance(60000);const expired=polls.length;
 check(stops.at(-1)===renewed,'W4 expired state releases even while refresh hangs');
 await advance(60001);stateMode='';finishState();await advance();
 check(polls.length===expired,'W4 over-age state cannot start watch');
 render(null);render([a]);await advance();
 root.unmount();check(!invalid&&!timers.size,'S3-1 only discovery_state/discovery_tick; timers cleaned');
 check(!badHints&&stops.length===sessions.size&&sessions.size>0,'W3 discovery_hints exact IPC shape, scoped UUID, one stop per token including unmount');
 result.textContent+='FIXTURE complete';
}
run().catch(error=>log('FIXTURE failed '+error.message+' ticks='+ticks.join()+', reads='+reads));
