import {coverBatchSize,coverCancelled,coverStreaming} from './desktop';
import {coverRead,mediaActive} from './browseCache';
import {previewSession} from './previewStore';
import {classify} from './comparisonDiagnostics';
import {joinCover,requestCovers,type RequestSlot} from './coverRequests';

export type Job=RequestSlot & {
 viewer:boolean;grid:boolean;small:boolean;search:boolean;distance:()=>number;inWindow:()=>boolean;scope:string;proxy:string;visit?:string;
 status:(value:'loading'|'backoff'|'unavailable')=>void;
 live:()=>boolean;fallback:()=>void;retry:()=>void;warn:(message:string)=>void;
 done:(url:string,save?:boolean)=>void;
};
type Batch={controller:AbortController;pending:Set<Job>;grid:boolean;viewer:boolean};
const waiting=new Set<Job>(),active=new Set<Batch>(),suspended=new Map<string,number>();
const expiredRetries=new WeakSet<Job>();
let comparing=0,pumpTimer:number|undefined,settle:number|undefined;
let direction=1,slowSince=0;
const positions=new WeakMap<HTMLElement,{offset:number;time:number}>();
export function coversIdle(){return !active.size&&!waiting.size&&!comparing}
export function viewerBusy(){return !!active.size||[...waiting].some(j=>j.viewer)}
export function holdGridCovers(){
 comparing++;
 for(const batch of active)if(batch.grid&&batch.pending.size)batch.controller.abort();
 return ()=>{comparing--;schedulePump()};
}
export function shareHD(id:string,url:string){
 for(const job of waiting)if(job.id===id||job.hdId===id){
  waiting.delete(job);if(job.live())job.done(url);
 }
}
export function forget(job:Job){
 waiting.delete(job);
 for(const batch of active)if(batch.pending.delete(job)&&!batch.pending.size)batch.controller.abort();
}
export function enqueue(job:Job){
 // A second card may mount after submission but before the next pump. It
 // must consume the active slot rather than queue another remote read.
 if(joinCover(job,({value,error},adoptedHD)=>{
  if(!job.live())return;
  const failure=show(job,value,adoptedHD,error);
  if(failure!==undefined)void resumeGrid([job],failure);
 }))return;
 waiting.add(job);
 if(job.viewer)for(const batch of active)if(batch.grid&&batch.pending.size&&![...batch.pending].some(j=>j.id===job.id))batch.controller.abort();
 schedulePump();
}
function peerBackoff(j:Job){return JSON.stringify([j.scope,j.row.peer])}
// Let native playback limits govern visible workbench and search covers.
// Offscreen prefetch and the separate video frame queue stay paused.
function visibleGrid(j:Job){return j.grid&&j.distance()===0}
function eligible(j:Job){
 if(j.viewer)return true;
 if(mediaActive&&!visibleGrid(j))return false;
 return !j.grid||(!comparing&&settle===undefined&&!suspended.has(j.scope)&&!suspended.has(peerBackoff(j)));
}
// Cache reads bypass this gate. Small movements coalesce for at most 100ms;
// high-speed jumps invalidate unsent work and wait for the final layout.
window.addEventListener('scroll',event=>{
 const target=event.target===document?document.scrollingElement:event.target;
 if(!(target instanceof HTMLElement)||event.target!==document&&!target.matches('main.desk-pane'))return;
 const offset=target.scrollTop,now=performance.now(),last=positions.get(target);
 const delta=offset-(last?.offset??0),dt=last?now-last.time:100;
 if(delta)direction=Math.sign(delta);
 positions.set(target,{offset,time:now});
 const speed=Math.abs(delta)/Math.max(16,dt),fast=Math.abs(delta)>=target.clientHeight*.6||speed>1.4;
 clearTimeout(settle);
 if(fast){
  slowSince=0;
  for(const batch of active){
   if(!batch.grid||!batch.pending.size||batch.controller.signal.aborted)continue;
   // Wheel velocity alone does not invalidate a slow file transfer. A search
   // batch can still include the very same visible album after several ticks.
   if([...batch.pending].some(j=>(j.search||mediaActive)&&j.live()&&visibleGrid(j)))continue;
   batch.controller.abort();
  }
 }else if(!slowSince)slowSince=now;
 const delay=fast?Math.min(175,90+speed*6):Math.max(0,Math.min(42,slowSince+100-now));
 // During a continuous slow scroll, avoid starving the viewport by resetting
 // the trailing timer on every animation frame.
 if(!fast&&now-slowSince>=100){settle=undefined;slowSince=0;pump();return}
 const timer=window.setTimeout(()=>requestAnimationFrame(()=>{
  if(settle!==timer)return;
  settle=undefined;slowSince=0;pump();
 }),delay);
 settle=timer;
},{capture:true,passive:true});

// At a local page boundary the wheel keeps turning but scroll events stop.
// Don't mistake that temporary gap for a settled viewport. Never postpone
// visible work at the actual end, or for a short list without a scrollbar.
const boundaryStart=new WeakMap<Element,number>();
window.addEventListener('wheel',event=>{
 if(event.ctrlKey||event.deltaY<=0||!(event.target instanceof Element))return;
 const pane=event.target.closest('main.desk-pane');
 if(!pane||pane.scrollHeight<=pane.clientHeight+1)return;
 // Allow a line of slack for the pending state and fractional scroll offsets.
 const tail=pane.querySelector('.search-page .search-tail');
 if(!tail||pane.scrollHeight-pane.scrollTop-pane.clientHeight>tail.clientHeight+2)return;
 const now=performance.now(),start=boundaryStart.get(tail)??now;
 boundaryStart.set(tail,start);
 // Never keep resetting the timer at the same boundary on a slow local read.
 if(now-start>=700)return;
 clearTimeout(settle);
 const timer=window.setTimeout(()=>{
  if(settle!==timer)return;
  settle=undefined;slowSince=0;pump();
 },Math.min(175,700-(now-start)));
 settle=timer;
},{capture:true,passive:true});

async function resumeGrid(batch:Job[],error:unknown){
 const first=batch[0];
 if(!first?.grid||!batch.some(j=>j.live()))return;
 const session=previewSession(first.scope);
 if(!session)return;
 const verify=error==='群组核验暂缓5秒'?5:error==='群组核验暂缓10秒'?10:0;
 const platform=classify(error,'request')==='cooldown';
 if(!platform&&!verify){for(const job of batch)if(job.live())job.status('unavailable');return}
 const seconds=verify||await session.remainingWait().catch(()=>-1);
 if(!session.current())return;
 if(!Number.isSafeInteger(seconds)||seconds<0){for(const job of batch)if(job.live())job.status('unavailable');return}
 // The last native slot can settle after the wait has already expired.
 // Recheck only unfinished, live slots once; a stale error must not spin.
 if(!seconds){
  for(const job of batch)if(job.live()){
   if(expiredRetries.has(job)){job.status('unavailable');continue}
   expiredRetries.add(job);waiting.add(job);
  }
  schedulePump();return;
 }
 const key=verify?peerBackoff(first):first.scope;
 for(const job of batch)if(job.live()){job.status('backoff');waiting.add(job)}
 const end=performance.now()+seconds*1000;
 if(end<=(suspended.get(key)??0))return;
 suspended.set(key,end);
 window.setTimeout(()=>{
  if(suspended.get(key)!==end)return;
  suspended.delete(key);schedulePump();
 },Math.min(seconds*1000,2147483647));
}
function schedulePump(){
 if(pumpTimer!==undefined||active.size>=2||document.hidden)return;
 pumpTimer=window.setTimeout(()=>{pumpTimer=undefined;pump()},16);
}
function priority(job:Job){
 const distance=job.distance();
 // Signed distance: prefer near rows in the direction of travel, but do
 // not let a distant speculative row outrank the opposite near neighbour.
 return {job,rank:job.viewer?-1:distance===0?0:1+Math.abs(distance)*(Math.sign(distance)===direction?1:2)};
}
function pump(){
 if(document.hidden)return;
 for(const job of waiting)if(!job.live())waiting.delete(job);
 const ordered=[...waiting].filter(eligible).map(priority).sort((a,b)=>a.rank-b.rank);
 while(ordered.length&&active.size<2){
  const first=ordered[0].job;
  // A cross-group search must not fill a batch with distant rows from one
  // peer while another peer still has visible covers waiting for its turn.
  const visiblePeers=ordered[0].rank===0&&ordered.some(x=>x.rank===0&&x.job.row.peer!==first.row.peer);
  // Native streaming fills its own lanes, including mixed document/photo
  // windows. Preserve small waves for non-streaming photo and queue hosts.
  const streaming=first.grid&&coverStreaming();
  if((streaming||first.small)&&[...active].some(b=>b.grid))return;
  const jobs:Job[]=[],limit=streaming||first.small?coverBatchSize:2;
  for(let i=0;i<ordered.length&&jobs.length<limit;){
   if(visiblePeers&&ordered[i].rank>0)break;
   const {job}=ordered[i];
   if((!streaming&&job.small!==first.small)||job.viewer!==first.viewer||job.grid!==first.grid||job.row.peer!==first.row.peer||
    job.proxy!==first.proxy||job.scope!==first.scope||job.visit!==first.visit){i++;continue}
   jobs.push(job);ordered.splice(i,1);waiting.delete(job);
  }
  const batch={controller:new AbortController(),pending:new Set(jobs),grid:first.grid,viewer:first.viewer};
  active.add(batch);
  void coverRead(()=>send(jobs,batch)).catch(()=>{}).finally(()=>{
   active.delete(batch);
   for(const j of batch.pending)if(j.live())waiting.add(j);
   if([...waiting].some(eligible))schedulePump();
  });
 }
}
async function send(jobs:Job[],batch:Batch){
 const first=jobs[0],session=previewSession(first.scope);
 if(!session||!first.live()||document.hidden||!eligible(first))return;
 // A scroll/layout change can precede its IntersectionObserver delivery.
 jobs=jobs.filter(j=>{
  const keep=j.live()&&j.inWindow();
  if(!keep)batch.pending.delete(j);
  return keep;
 });
 if(!jobs.length)return;
 const signal=AbortSignal.any([batch.controller.signal,session.signal]);
 const errors=new Map<unknown,Job[]>();
 for(const job of jobs)job.status('loading');
 await requestCovers(jobs,first.proxy,first.visit,jobs.some(job=>job.small),false,signal,(i,{value,error},adoptedHD)=>{
  const job=jobs[i];
  if(!job.live())return;
  batch.pending.delete(job);
  const failure=show(job,value,adoptedHD,error);
  if(failure!==undefined){const group=errors.get(failure)??[];group.push(job);errors.set(failure,group)}
 });
 for(const [error,failed] of errors)await resumeGrid(failed,error);
}
function show(job:Job,value:import('./desktop').CoverReply,adoptedHD:boolean,error?:unknown){
 const failure=error??(value&&typeof value==='object'&&'failure' in value?value.failure:undefined);
 if(failure!==undefined){
  if(failure===coverCancelled){waiting.add(job);schedulePump();return}
  if(failure instanceof Error||failure==='读取失败，请稍后重试'||failure==='网络或引擎连接中断'){job.retry();return}
  return failure;
 }
 if(!value)job.retry();
 else if(typeof value==='string')job.done(`data:image/jpeg;base64,${value}`,!adoptedHD);
 else if('frame' in value)job.fallback();
 else if('temporary' in value){
  job.done(`data:image/jpeg;base64,${value.temporary}`);
  if(value.warning)job.warn(`预览缓存未写入：${value.warning}`);
 }
}
document.addEventListener('visibilitychange',()=>{
 if(!document.hidden)schedulePump();else for(const batch of active)batch.controller.abort();
});
window.addEventListener('media-activity',()=>{
 if(!mediaActive)setTimeout(schedulePump,250);
 else {
  for(const batch of active)if(!batch.viewer&&![...batch.pending].every(visibleGrid))batch.controller.abort();
  schedulePump();
 }
});
