import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {MediaContext} from '../src/mediaContext';
import CrossCheckHost from '../src/CrossCheckHost';
import MessageCard from '../src/MessageCard';
import CandidateGrid from '../src/CandidateGrid';
import '../src/App.css';
import '../src/Groups.css';
import {scanGroup} from '../src/crossCheck';
import {configurePreviewStore} from '../src/previewStore';
import {desktop} from '../src/desktop';

window.exerciseWater=async()=>{
 const trace=[],failures=[],fixture=[],calls=[],remote=[];
 const check=(ok,label)=>{trace.push({ok,label});if(!ok)failures.push(label)};
 const account='81',root='fixture',peer='-1000000000011',other='-1000000000022';
 const revoke=configurePreviewStore({account,root,searchPeers:new Set([peer,other])});
 const canvas=document.createElement('canvas');canvas.width=320;canvas.height=200;
 const ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,160,200);
 const jpeg=canvas.toDataURL('image/jpeg'),pixel=jpeg.split(',')[1];
 const row=(id,extra={})=>({peer,kind:'video',name:'video '+id,size:1000,line:id,message_id:id,media_id:'document:'+id,duration:20,sourceTitle:'Alpha',removed:false,previewAllowed:true,downloadBlocked:'仅预览',catalog:{item:0,version:'v'+id,local:'none',remote:'normal'},...extra});
 const source=row(1,{variants:[{media_id:'document:9'}]});
 const data=[source,row(2,{duration:100,variants:[{media_id:'document:9'}]}),row(3,{duration:21}),row(4,{duration:22}),row(5,{variants:[{media_id:'document:2'}]}),row(6,{duration:undefined}),row(7,{previewAllowed:false}),row(8)];
 const page=(rows,after=null)=>({rows,after,matched:data.length,complete:false});
 const query=async(a,r,q)=>{
  calls.push(q);if(a!==account||r!==root||q.category!=='video'||q.peer!==peer||q.includeRemoved)fixture.push('query scope');
  return q.after?page(data.slice(4)):page(data.slice(0,4),{id:4,rank:4,epoch:1,generation:1});
 };
 desktop.search=query;
 const disk=new Map();let serial=0;
 window.__TAURI_INTERNALS__={transformCallback:()=>++serial,unregisterCallback(){},async invoke(cmd,args){
  if(cmd==='preview_cache'){if(args.value)disk.set(args.key.resource,args.value);return disk.get(args.key.resource)??null}
  if(cmd==='media_covers'){
   if(!args.comparison||args.idle||args.visit)fixture.push('cover mode');
   return args.choices.map(c=>{remote.push(c.message_id);return c.message_id===6?{frame:true}:pixel});
  }
  fixture.push(cmd);throw Error('unexpected IPC');
 }};
 let last;const steps=[];
 const input={account,root,proxy:'',source,target:peer,threshold:97,allows:r=>r.message_id!==8,online:r=>r.previewAllowed,signal:new AbortController().signal,report:s=>{last=s;steps.push(s)}};
 try{
  await scanGroup(input);
  check(calls.length===2&&calls[1].after.id===4&&last.checked===8&&!last.complete,'full peer index uses cursor and retains incomplete history');
  check(steps.some(s=>s.phase==='index'&&s.hits.length===1)&&last.hits.map(h=>h.row.message_id).join()==='2,5,3','same post excluded; cross-page quality aliases and visual matches');
  check(last.hits[2]?.score===100&&last.missing===2&&last.blocked===1,'score, blocked rows and unavailable covers');
  check(remote.join()==='1,3,6','duration pruning, permission checks, no frame fallback');
  await scanGroup({...input,source:{...source,peer:other}});
  check(last.hits[0].row.message_id===1,'same message number in another group is not self');
  disk.clear();const before=remote.length;
  window.dispatchEvent(new CustomEvent('media-activity',{detail:true}));
  await scanGroup(input);
  window.dispatchEvent(new CustomEvent('media-activity',{detail:false}));
  check(last.sourceMissing&&last.hits.length===2&&remote.length===before,'playback protects network and keeps exact results');
  const controller=new AbortController();let delivered=0;
  desktop.search=async()=>{controller.abort();return page(data)};
  await scanGroup({...input,signal:controller.signal,report:()=>delivered++}).catch(e=>{if(e.name!=='AbortError')throw e});
  desktop.search=query;
  const app=createRoot(document.getElementById('root')),played=[],located=[];
  const wait=async(fn,label)=>{for(let i=0;i<150;i++){const value=fn();if(value)return value;await new Promise(r=>setTimeout(r,20))}throw Error(label)};
  const find=(selector,text)=>[...document.querySelectorAll(selector)].find(el=>el.textContent.includes(text));
  const tracked=[peer,other].map((id,i)=>({peer:id,permission:'allowed',dialog:{id,title:i?'Beta':'Alpha',protected:false}}));
  const media={scope:JSON.stringify([account,root]),proxy:'',favorite:()=>false,progress:()=>0,position:()=>0,local:()=>false,hover:()=>{},open:r=>played.push(r)};
  const host=child=>app.render(h(MediaContext.Provider,{value:media},h(CrossCheckHost,{account,root,active:true,tracked,locate:r=>located.push(r)},child)));
  const menu=async selector=>{
   const card=await wait(()=>document.querySelector(selector),'card '+selector);
   card.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:60,clientY:100}));
   return wait(()=>find('[role=menuitem]','对查'),'cross-check menu '+selector);
  };
  try{
   host(h(MessageCard,{post:{rows:[{...source,peer:other}],published:1700000000},text:'',blocks:{ids:new Set(),allows:()=>true},onLocate:()=>{}}));
   (await menu('.ms-attachment')).click();
   const option=await wait(()=>find('label,button[role=radio]','Alpha'),'target selector');option.click();
   (await wait(()=>find('button','开始对查'),'start')).click();
   await wait(()=>document.body.innerText.includes('确认重复'),'result group');
   (await wait(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='播放'),'play')).click();
   check(played[0]?.peer===peer,'message search opens target playback only on explicit click');
   (await wait(()=>find('button','定位到消息'),'locate')).click();
   check(located[0]?.peer===peer,'locate selected target message');
   for(const resource of [false,true]){
    host(h(CandidateGrid,{key:String(resource),group:true,result:{rows:[source],root,count:1,bytes:1000},scope:'fixture'+resource,proxy:'',busy:false,localOnly:true,enqueue:async()=>{},searchCovers:resource?{key:'test',rows:[source]}:undefined}));
    await new Promise(r=>setTimeout(r,80));
    check(!!(await menu('.candidate-slot .candidate')),resource?'resource search menu':'workbench menu');
   }
  }finally{app.unmount()}
  check(delivered===1,'cancelled page cannot publish late results');
 }catch(e){failures.push(e.message)}finally{revoke()}
 return {trace,failures,fixture};
};
