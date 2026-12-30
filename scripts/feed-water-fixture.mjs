import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import GroupFeed from '../src/GroupFeed';
import {configurePreviewStore} from '../src/previewStore';
import MediaHost from '../src/MediaHost';
import {loadView,saveView} from '../src/candidateModel';
import '../src/App.css';
import '../src/Groups.css';

const mode=location.search.slice(1), account='202',root='sandbox',group='-201';
const switching=mode==='switch12',mixed=mode==='mixed12'||switching,exact=mode==='exact200';
const reopenGate=Promise.withResolvers();
const scope=JSON.stringify([account,root,group]);
if(mixed)saveView(scope,{...loadView(scope),layout:switching?'grid':'list',cols:4});
const trace=[], failures=[], fixture=[], requests=[], covers=[], times=[], blocked=[];
const gate=Promise.withResolvers(), nextGate=Promise.withResolvers();
const $=selector=>document.querySelector(selector);
const cards=()=>Array.from(document.querySelectorAll('.candidate-slot'));
const ready=()=>$('[aria-label="首次收录"]');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const eq=(input,expected,actual)=>{
 trace.push({input,expected,actual});
 if(JSON.stringify(actual)!==JSON.stringify(expected))failures.push(input);
};
async function wait(fn,label){for(let n=0;n<220;n++){if(fn())return;await sleep(40)}throw Error(label)}
let ms=0;
const native=window.setTimeout.bind(window);
const base=Date.now();Date.now=()=>base+ms;
let deadline;
window.setTimeout=(fn,delay,...args)=>{
 if(delay===5000){deadline={at:ms+delay,fn};return 0}
 return native(fn,delay,...args);
};
function tick(n){ms+=n;if(deadline&&deadline.at<=ms){deadline.fn();deadline=undefined}}
const style=document.createElement('style');
style.textContent=`main.desk-pane{display:block!important;height:400px!important;width:900px!important;padding:0!important;overflow-y:auto!important;overflow-anchor:none} .candidate-grid{gap:0!important}.candidate-slot{height:200px!important;min-height:0!important;animation:none!important} .candidate{height:190px!important}`;
// One card per row lets a real one-row scroll cross 60 -> 59 without changing the dataset.
if(mixed)style.textContent+=`main.desk-pane{height:900px!important}.candidate-slot{height:75px!important}.candidate{height:74px!important}`;
document.head.append(style);
// Model a usable server cover, not an inline stripped placeholder.
const cv=document.createElement('canvas');cv.width=320;cv.height=180;
const pixel=cv.toDataURL('image/jpeg').split(',')[1];
const paged=['water','speed'].includes(mode);
let cooling=mode==='cool',count=paged?112:['cool','visit','restore'].includes(mode)?16:0;
let next=paged?889:null,head=1000,serial=0,reads=0;
if(mixed){count=96;next=head-count+1} // cached 24 videos + 72 photos, ready to measure before head refresh
const page=()=>({root,cooling,next,count,bytes:count*4096,anchor:null,newest:count?head:null,
 rows:Array.from({length:count},(_,i)=>{
  const id=head-i,photo=mixed?i%4!==0:mode==='water'&&id%5===0;
  return {peer:group,line:i+1,message_id:id,media_id:`document:${id}`,date:1700000000,
   name:`sample-${id}.${photo?'png':'mp4'}`,kind:photo?'photo':'video',size:4096,width:320,height:180,
   catalog:{remote:'normal',local:'none',version:`document:${id}`,item:0,sources:[]}};
 })});
window.isTauri=true;
window.__TAURI_INTERNALS__={async invoke(cmd,args={}){
 if(cmd==='media_page')return {rows:[],more:false};
 if(cmd==='catalog_preferences')return args.settings??{category:mixed?'video':'media',sort:'newest',filenameOnly:false};
 if(cmd==='catalog_feed'){
  reads++;if(exact)trace.push({localRead:reads,open:serial,count,requests:requests.length});
  return page();
 }
 if(cmd==='catalog_search'){
  const video=mixed?count/4:count;
  return {rows:[],after:null,matched:count,counts:{all:count,video,image:count-video,files:0,gif:0},complete:exact,total:mixed?580:exact||count?200:null};
 }
 if(cmd==='preview_cache')return args.value??null;
 if(cmd==='media_covers'){
  if(cooling)failures.push('cool-cover');
  if(mode==='visit'&&args.visit!=='synthetic')failures.push('cover-visit');
  return args.choices.map(({message_id})=>{covers.push(message_id);return mode==='ready'?pixel:null});
 }
 const isHead=cmd==='cadence_head'&&args.peer===group&&args.proxy===''&&typeof args.force==='boolean'&&!('before' in args);
 const history=cmd==='preview_links'&&args.group===group&&args.root===root&&Number.isInteger(args.before);
 if(isHead||history){
  if(mode==='visit'&&args.visit!=='synthetic')failures.push('visit-not-forwarded');
  if(cooling)failures.push('cool-preview');
  trace.push({cursor:args.before??null,visible:cards().length,screen:$('.candidate-shell')?.dataset.screen});
  requests.push(args.before??null);times.push(performance.now());
  if(mode==='restore'&&requests.length===1)throw '窗口处于后台';
  if(mixed){
   const {screen,first,fast}=$('.candidate-shell').dataset;
   const ahead=cards().length-first-screen;
   if(switching&&requests.length<=2){
    eq('grid capacity larger than list',true,+screen>12);
    if(requests.length===2){
     $('[aria-label="紧凑列表"]').click();
     await wait(()=>$('.candidate-shell').dataset.screen==='12','remeasured list');
    }
   }else
   eq('regular water at request '+requests.length,[12,'false',[12,88,119,59][requests.length-1]],[+screen,fast,ahead]);
  }
  if(exact){
   if(serial===2)await reopenGate.promise;
   else if(history){await nextGate.promise;count=200;next=null}
   else{await gate.promise;count=24;next=977}
  }else if(mixed){
   if(history){
    if(args.before!==next)failures.push('mixed cursor');
    if(requests.length===4)await nextGate.promise;
   }else await gate.promise;
   // 3 photos between each pair of videos. Stop one short of target, then exactly at target.
   const videos=[100,131,132,145][requests.length-1];
   if(!videos)throw Error('unexpected mixed page');
   count=videos*4;next=videos===145?null:head-count+1;
   trace.push({videos,photos:count-videos,next});
  }else if(mode==='speed'&&args.before){count+=40;next-=40}
  else if(mode==='water'){
   if(args.before){
    if(args.before!==next)failures.push('cursor');
    if(requests.length===3)await gate.promise;
    count+=20;next=requests.length>=7?null:next-20;
   }else if(requests.length===2){head+=4;count+=4}
  }else if(['skip','timeout','ready'].includes(mode)){
   if(args.before){await nextGate.promise;count=40;next=null}
   else{await gate.promise;count=24;next=977}
  }
  return page();
 }
 blocked.push(cmd);throw Error('unexpected IPC');
}};
if(mode==='visit')configurePreviewStore({account,root,visit:'synthetic'});
const tree=createRoot($('#root'));
function open(){
 tree.render(h(MediaHost,{scope:JSON.stringify([account,root]),jobs:[],view:'groups',proxy:'',download:()=>blocked.push('download')},
  h('main',{className:'desk-pane'},h(GroupFeed,{key:++serial,account,scope,args:{root,group,proxy:''},active:true,busy:false,visit:mode==='visit'?'synthetic':undefined,enqueue:()=>blocked.push('enqueue')}))));
}
function select(label,value){const el=$(`[aria-label="${label}"]`);el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}))}
const refresh=()=>Array.from(document.querySelectorAll('button')).find(x=>x.textContent==='刷新');
window.exerciseWater=async()=>{
 try{
  open();await wait(()=>$('.candidate-shell'),'shell');
  if(!mixed)select('网格列数','4');
  if(exact){
   await wait(()=>ready()&&requests.length===1&&deadline,'cold start');
   gate.resolve();await wait(()=>ready()?.innerText.includes('视频 24'),'first batch');
   eq('exact first batch','全群已收录 24 / 200',ready().querySelector('p').innerText.split(' · ')[0]);
   tick(120);ready().querySelector('button').click();
   await wait(()=>!ready()&&cards().length===24,'early entry');
   eq('skip before deadline with history pending',[120,24],[ms,count]);
   await wait(()=>requests.length===2,'history after skip');nextGate.resolve();
   await wait(()=>cards().length===200,'continued to 200');
   eq('history cursor after skip',[null,977],requests.slice());
   const previousReads=reads;
   tick(31000);open(); // expire the shared head check, keep the same synthetic catalog
   await wait(()=>reads>previousReads&&requests.length===3,'reopen verification');
   eq('same catalog visible at head request',[null,200,false],[requests[2],trace.filter(t=>'cursor' in t)[2].visible,!!ready()]);
   eq('local read before verification',2,trace.find(t=>t.open===2)?.requests);
   reopenGate.resolve();await wait(()=>reads>=previousReads+2,'verified');
  }else if(mixed){
   eq('initial layout',switching?'grid':'list',$('.candidate-grid').dataset.layout);
   const main=$('main'),data=()=>$('.candidate-shell').dataset;
   const ahead=()=>cards().length-Number(data().first)-Number(data().screen);
   await wait(()=>(switching?+data().screen>12:data().screen==='12')&&requests.length===1,'layout before first reply');gate.resolve();
   await wait(()=>cards().length===132,'120 ahead');await sleep(1800);
   eq('regular target at 120, continued at 119',[12,120,'false',null,601,477],[+data().screen,ahead(),data().fast,...requests]);
   eq('video-only despite 396 photos',true,cards().every((el,i)=>+el.dataset.message===head-i*4));
   async function scroll(first){
    tick(1000);main.scrollTop+=cards()[first].getBoundingClientRect().top-main.getBoundingClientRect().top;
    await wait(()=>+data().first===first,'scroll '+first);
    if(data().fast!=='false'||data().screen!=='12')failures.push('not regular 12 at '+first);
   }
   await scroll(0);await sleep(1000);
   const positions=[...new Set(covers)].map(id=>(head-id)/4+1).sort((a,b)=>a-b);
   trace.push({initialCoverPositions:positions});
   // A 48-item grid can already have requested all 100 available covers before switching.
   const maxCovers=switching?100:72;
   eq('contiguous covers within initial and current layouts',true,positions.length>=48&&positions.length<=maxCovers&&positions.every((n,i)=>n===i+1));
   for(let i=10;i<=60;i+=10)await scroll(i);
   await sleep(1800);eq('60 does not refill',[60,3],[ahead(),requests.length]);
   await scroll(61);await wait(()=>requests.length===4,'59 refill');
   eq('59 refills',[59,473],[ahead(),requests[3]]);nextGate.resolve();
   await wait(()=>cards().length===145&&main.innerText.includes('已到末尾'),'short history');await sleep(1800);
   eq('stop below target when exhausted',[72,4],[ahead(),requests.length]);
   select('群内资源分类','image');await wait(()=>cards().length===435,'cached photos');await sleep(600);
   eq('switch uses collected photos without paging',[true,4],[cards().every(el=>(head-Number(el.dataset.message))%4!==0),requests.length]);
  }else if(['skip','timeout','ready'].includes(mode)){
   await wait(()=>ready()&&requests.length&&deadline,'preparing');
   eq('empty unknown ratio',true,ready().innerText.includes('统计中')&&!ready().innerText.includes('%'));
   if(mode==='timeout'){
    tick(4999);await sleep(40);eq('4999ms waiting',true,!!ready());tick(1);
   }else if(mode==='skip'){
    tick(120);ready().querySelector('button').click();
   }else{
    gate.resolve();await wait(()=>ready()?.innerText.includes('24 / 约 200'),'estimate');
    eq('24 video and date',true,ready().innerText.includes('视频 24')&&ready().innerText.includes('2023'));
   }
   await wait(()=>!ready(),'not-entered');
   eq('entry ms',mode==='timeout'?5000:mode==='skip'?120:0,ms);
   gate.resolve();await wait(()=>requests.length===2,'continuation');nextGate.resolve();
   await wait(()=>cards().length===40,'continued');eq('continued pages',[null,977],requests);
  }else if(mode==='restore'){
   await wait(()=>requests.length===1&&!refresh().disabled,'background head settled');
   eq('keep cached grid without stale warning',[16,false],[cards().length,!!$('[role=alert]')]);
   window.dispatchEvent(new Event('focus'));
   await wait(()=>requests.length===2,'retry on restore');
   eq('only head retried',[null,null],requests);
  }else if(mode==='cool'){
   await wait(()=>cards().length===16,'cached');refresh().click();await sleep(300);open();
   await wait(()=>reads>=2&&cards().length===16,'reopened');refresh().click();await sleep(300);
   eq('cool cache/cards, pages, covers',[16,0,0],[cards().length,requests.length,covers.length]);
   cooling=false;tick(5000);document.dispatchEvent(new Event('visibilitychange'));
   await wait(()=>requests.length===1,'unlocked');open();await sleep(500);
   eq('reopen shared',1,requests.length);refresh().click();await wait(()=>requests.length===2,'manual');eq('force refresh',2,requests.length);
  }else if(mode==='speed'){
   await wait(()=>requests.length===1&&$('.candidate-shell').dataset.screen==='8','screen');
   const main=$('main');tick(1000);
   main.scrollTop+=cards()[72].getBoundingClientRect().top-main.getBoundingClientRect().top+5;
   await wait(()=>cards().length===232,'target-144');await sleep(1800);
   eq('fast refill to 18 screens in 40-item pages',[null,889,849,809],requests);
   eq('visible ahead after refill',152,cards().length-Number($('.candidate-shell').dataset.first)-8);
  }else if(mode==='visit'){
   await wait(()=>requests.length&&covers.length,'visit-head');eq('removed sync all',false,!!$('.sync-all'));
  }else{
   await wait(()=>requests.length===1&&$('.candidate-shell').dataset.screen==='8','screen');await sleep(1000);
   eq('ahead104 no refill',1,requests.length);
   trace.push({initialCoverMin:Math.min(...covers),initialCoverMax:Math.max(...covers)});
   eq('cover range within cards 1..40, reaches 25',true,covers.length>0&&Math.min(...covers)>=961&&Math.min(...covers)<=976);
   const main=$('main');const pin=cards()[40];main.scrollTop+=pin.getBoundingClientRect().top-main.getBoundingClientRect().top+10;
   await sleep(90);const before=pin.getBoundingClientRect().top;refresh().click();
   await wait(()=>cards().length===116,'added');await sleep(100);
   trace.push({before,after:pin.getBoundingClientRect().top});eq('head +4 anchor within 0.5px',true,Math.abs(before-pin.getBoundingClientRect().top)<=.5);
   eq('new count',true,main.innerText.includes('有 4 条新媒体'));
   tick(100);main.scrollTop+=cards()[76].getBoundingClientRect().top-main.getBoundingClientRect().top+5;
   await wait(()=>requests.length>=3,'low');const d=$('.candidate-shell').dataset;
   eq('screen, ahead, fast',[8,32,'true'],[+d.screen,116-d.first-d.screen,d.fast]);
   select('群内资源分类','image');await sleep(120);
   const anchor=cards().find(x=>x.getBoundingClientRect().bottom>main.getBoundingClientRect().top+4);
   const offset=anchor?.getBoundingClientRect().top;gate.resolve();
   await wait(()=>requests.length===7&&main.innerText.includes('已到末尾'),'sparse-end');await sleep(600);
   eq('sparse pages stop',[null,null,889,869,849,829,809],requests);
   eq('image-only final count',43,cards().length);
   trace.push({offset,after:anchor?.getBoundingClientRect().top});eq('late anchor within 0.5px',true,!!anchor&&Math.abs(offset-anchor.getBoundingClientRect().top)<=.5);
   eq('yield after 3',true,times[6]-times[5]>=1400);
  }
 }catch(e){failures.push(e.message)}
 trace.push({pages:requests,coverCalls:covers.length,range:[Math.max(...covers),Math.min(...covers)],visible:cards().length,screen:$('.candidate-shell')?.dataset.screen});
 eq('video body/download/unknown IPC',[],blocked);
 return {trace,failures,fixture};
};
