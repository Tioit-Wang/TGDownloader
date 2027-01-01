import {desktop,type Group,type Preview,type Row} from './desktop';
import {mediaActive as playing,readsIdle,remember,snapshot,warmHead} from './browseCache';
import {trace} from './mediaTrace';
import {coversIdle,warmCover} from './Cover';
import {mergePage} from './GroupFeed';

// One pass per verified workspace. Pausing, changing selection or polling the
// group list must not replenish the network budget or restart at group one.
export function warmPlan(){
 return {seen:new Set<string>(),covers:10,coolUntil:0};
}
let inFlight=false;

export function warmGroups(plan:ReturnType<typeof warmPlan>,groups:Group[],selected:string[],user:string,root:string,proxy:string){
 const workspace=JSON.stringify([user,root]);
 const peers=groups.filter(g=>typeof g.protected==='boolean'&&g.id&&!selected.includes(g.id)&&!plan.seen.has(g.id)).map(g=>g.id);
 let live=true,quietAt=Date.now()+3000,index=0;
 const interrupt=()=>{quietAt=Date.now()+3000};
 const events=['pointerdown','keydown','scroll','wheel','visibilitychange','media-activity'];
 for(const event of events)window.addEventListener(event,interrupt,true);
 let covers:Row[]=[];
 let timer:number|undefined,idle:number|undefined;
 const allowed=()=>live&&!playing&&!document.hidden&&!document.querySelector('dialog[open]')&&
  Date.now()>=Math.max(quietAt,plan.coolUntil)&&readsIdle()&&coversIdle();
 function schedule(){
  if(!live||(!covers.length&&(index>=peers.length||plan.seen.size>=12)))return;
  timer=window.setTimeout(()=>{
   if(window.requestIdleCallback)idle=window.requestIdleCallback(step);
   else void step();
  },Math.max(2000,plan.coolUntil-Date.now()));
 }
 async function step(){
  if(inFlight||!allowed()){schedule();return}
  inFlight=true;
  try{
   if(covers.length){
    const row=covers.shift()!;
    await warmCover(workspace,proxy,row,()=>{
     if(!allowed())return false;
     plan.covers--;return true;
    },()=>live);
    return;
   }
   const group=peers[index];
   const key=JSON.stringify(['browse-v2',user,root,group]);
   const saved=await snapshot<Preview>(key);
   if(!allowed())return;
   index++;plan.seen.add(group);
   const valid=(page:Preview)=>page.root===root&&page.rows.every(row=>row.peer===group);
   const old=saved&&valid(saved.value)?saved.value:undefined;
   let page=old;
   if(!page||!saved||saved.at<Date.now()-300000||saved.at>Date.now()){
    // Group preview always uses Filter::browsing. Never request history,
    // a stream, a local frame, or a download. Do not queue behind live reads.
    page=await warmHead(key,proxy,desktop.preview({group,proxy,idle:true,text:'',formats:[],minBytes:0,maxBytes:8192*1048576,layout:'{group}/{file}'}));
    if(!allowed()||!valid(page))return;
    const merged=mergePage(old,page);
    // Only foreground browsing may bridge a disjoint head and history.
    if(merged.gap)return;
    if(!await remember(key,{...merged,warmedAt:Date.now()}))throw Error('cache');
    trace('idle-page',0,page.rows.length);
   }
   covers=page.rows.slice(0,32).filter(row=>!row.localId&&!row.imageUrl&&row.message_id&&row.media_id&&row.size&&
    (row.kind==='video'||row.kind==='photo'||row.kind==='gif'||row.kind==='image')).slice(0,Math.min(2,plan.covers));
  }catch(e){
   covers=[];
   plan.coolUntil=Date.now()+(/平台等待|冷却|授权|身份不匹配|FLOOD/i.test(String(e))?900000:60000);
  }finally{inFlight=false;schedule()}
 }
 schedule();
 return ()=>{
  live=false;clearTimeout(timer);
  if(idle!==undefined)window.cancelIdleCallback(idle);
  for(const event of events)window.removeEventListener(event,interrupt,true);
 };
}
