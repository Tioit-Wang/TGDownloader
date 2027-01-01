// Real search, layout, observers, desktop cover bridge and scheduler. No external traffic.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import MessageSearch from '../src/MessageSearch';
import {MediaContext} from '../src/mediaContext';
import {configurePreviewStore} from '../src/previewStore';
import {coversIdle} from '../src/coverScheduler';
import '../src/Groups.css';
import '../src/App.css';

window.exerciseWater=async()=>{
 const trace=[],failures=[],fixture=[],batches=[],reads=[],writes=[],cancelled=[],disk=new Map();
 const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
 const check=(v,label)=>{trace.push({label,ok:!!v});if(!v)failures.push(label)};
 const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 async function wait(fn,label){for(let i=0;i<180;i++){if(fn())return;await delay(20)}throw Error(label)}
 const account='82',root='fixture-search',proxy='127.0.0.1:1',scope=JSON.stringify([account,root]);
 const group=id=>id%2?'-111':'-222';
 const canvas=document.createElement('canvas');canvas.width=320;canvas.height=200;
 const jpeg=canvas.toDataURL('image/jpeg'),pixel=jpeg.split(',')[1];
 canvas.width=32;canvas.height=22;
 const thumb=canvas.toDataURL('image/jpeg').split(',')[1];
 const app=createRoot($('#root'));
 let revoke=configurePreviewStore({account,root,searchPeers:new Set(['-111','-222'])});
 const media={scope,proxy,favorite:()=>false,local:()=>false,progress:()=>0,position:()=>0,
  hover:r=>{if(r)fixture.push('hover')},open:()=>fixture.push('open'),download:()=>fixture.push('download')};
 const row=(id,extra={})=>{const media_id=(id%3?'document:':'photo:')+id;
  return {peer:group(id),message_id:id,media_id,size:1000,line:id,kind:id%3?'video':'photo',name:'fixture'+id,sourceTitle:'fixture',removed:false,
   catalog:{item:0,version:media_id,remote:'normal',local:'none',versions:1},...extra}};
 const forbidden=new Set([6,7,8,9,10,1001,1002,1003]);
 const pages=[];
 const delayedPage=Promise.withResolvers();
 const query=async q=>{
  pages.push([q.text,!!q.messages,q.after?.id]);
  if(!q.messages){
   const rows=Array.from({length:q.after?6:90},(_,i)=>row((q.after?1091:1001)+i,{downloadBlocked:'请定位到原群核验后下载'}));
   if(!q.after){rows[0].removed=true;rows[1].catalog.remote='denied';rows[2].peer='-333'}
   return {rows,matched:96,counts:{all:96},complete:true,after:q.after?null:{id:90,rank:90}};
  }
  if(q.text==='boundary'&&q.after)await delayedPage.promise;
  const base=q.text==='fixture'?0:q.text==='short'?500:q.text==='slow'?700:q.text==='boundary'?800:200;
  const posts=Array.from({length:base===500?1:24},(_,i)=>{
   const id=base+(q.after?24:0)+i+1,r=row(id);
   if([2,5,501].includes(id)||base===700)r.poster=thumb;
   if(id===4)r.poster='https://invalid.example/not-an-image';
   if(id===6)r.removed=true;
   if(id===7)r.peer='-333';
   if(id===8)r.downloadBlocked='blocked';
   if(id===9)r.catalog.remote='unknown';
   if(id===10)r.catalog.historical=true;
   return {key:`p${id}`,published:1700000000-id,rows:[r]};
  });
  if(!base&&!q.after)posts[0].rows.push(row(51,{peer:group(1),poster:thumb}),row(53,{peer:group(1)}));
  return {posts,rows:[],matched:base===500?1:48,complete:true,after:q.after||base===500?null:{id:24,rank:24}};
 };
 const props={account,root,query,onLocate:()=>{},preferences:async()=>({sort:'newest',category:'all',filenameOnly:false})};
 const render=active=>app.render(h('div',{className:'desk'},h('main',{className:'desk-pane',style:{height:610,maxWidth:880,overflowAnchor:'none'}},
  h(MediaContext.Provider,{value:media},h(MessageSearch,{...props,active})))));
 const type=text=>{const el=$('.ms-input input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,text);el.dispatchEvent(new Event('input',{bubbles:true}))};
 const ids=()=>batches.flatMap(b=>b.ids);
 let held,holdNext=false,serial=0;
 window.__TAURI_INTERNALS__={transformCallback:()=>++serial,unregisterCallback(){},async invoke(cmd,args){
  if(cmd==='preview_cache'){
   const key=args.key.resource,parts=JSON.parse(key),id=(typeof parts[0]==='string'&&parts[0].startsWith('[')?JSON.parse(parts[0]):parts)[2];
   if(args.account!==account||args.root!==root)fixture.push('cache scope');
   if(args.value){writes.push(id);disk.set(key,args.value);return args.value}
   reads.push(id);return id===1?jpeg:disk.get(key)??null;
  }
  if(cmd==='cancel_covers'){cancelled.push(args.token);return}
  if(cmd!=='media_covers'){fixture.push(cmd);throw Error('unexpected IPC')}
  const {choices,token,peer}=args,items=choices.map(c=>c.message_id);
  if(!choices.length||choices.length>32||args.proxy!==proxy||!token||!args.stream||args.idle||args.comparison||args.visit||JSON.stringify(args).includes('fixture'))fixture.push('payload');
  if(choices.some(c=>group(c.message_id)!==peer||forbidden.has(c.message_id)||c.message_id===1))fixture.push('ineligible or mixed groups');
  if(choices.some(c=>c.message_id%3?!(args.small&&!c.photo):!(c.photo?.width&&c.photo.height&&c.identity?.version===c.media_id)))fixture.push('quality');
  batches.push({token,ids:items});
  if(holdNext){holdNext=false;await new Promise(resolve=>{held={resolve,token,items}})}
  return items.map(id=>id===5?{frame:true}:pixel);
 }};
 try{
  render(true);await wait(()=>$('.ms-input input'),'input');type('fixture');await wait(()=>$('.ms-face img')?.naturalWidth,'first cache');
  const pane=$('main'),posts=()=>all('.ms-post'),pic=i=>posts()[i]?.querySelector('img');
  const jump=i=>{pane.scrollTop+=posts()[i].getBoundingClientRect().top-pane.getBoundingClientRect().top};
  await delay(250);check(!batches.length&&reads.length>0&&!reads.includes(24)&&!pic(23),'first page cache only, distant rows unmounted');
  check(pages.length===1&&!$('.ms-more')&&!$('.ms-results').innerText.includes('加载更多'),'no manual action or eager full scan');
  const preview=posts()[0].querySelectorAll('img')[1];
  check(preview?.naturalWidth===32&&!writes.includes(51)&&!pic(3)?.src,'embedded JPEG shown immediately, never persisted or replaced with external URL');
  await delay(700);
  check(preview?.naturalWidth===320&&ids().includes(53)&&!pane.scrollTop,'first visible album fills without a scroll, even without a poster');
  check(!ids().includes(4)&&!ids().includes(11),'first paint does not prefetch offscreen results');
  pane.scrollTop=310;await wait(()=>pic(1)?.naturalWidth&&pic(2)?.naturalWidth&&coversIdle(),'visible cross-group posters');
  check(batches.length>=2&&batches[0].ids.every(i=>[2,3,51,53].includes(i)),'visible before speculative rows across groups');
  check([51,53,2,3,4].every(i=>ids().includes(i))&&!ids().includes(24)&&!ids().includes(1),'album photos, documents and nearby rows, skip cache hits');
  check(!ids().some(i=>forbidden.has(i))&&new Set(ids()).size===ids().length,'scope, removed, blocked and stale rows excluded; no duplicate request');
  check(writes.includes(51)&&writes.includes(2),'photo and video cache writes');
  check(pic(4)?.naturalWidth===32&&!writes.includes(5),'no remote thumbnail keeps embedded fallback without opening video');
  check(pic(4).parentElement.querySelector('.search-cover-state')?.dataset.state==='unavailable','unavailable thumbnail does not spin forever');
  const prior=batches.length;
  window.dispatchEvent(new CustomEvent('media-activity',{detail:true}));
  for(const i of [11,15,19]){jump(i);await delay(22)}
  check(prior===batches.length,'fast jumps do not submit intermediate batches');
  const offset=pane.scrollTop,anchor=posts()[19].getBoundingClientRect().top;check(pane.scrollHeight-offset>pane.clientHeight*2,'prefetch begins before the bottom');
  window.dispatchEvent(new Event('catalog-committed'));
  await wait(()=>pic(19)?.naturalWidth===320,'visible video cover during playback');
  check(ids().includes(20)&&!ids().includes(24),'playback loads visible video but defers offscreen prefetch');
  window.dispatchEvent(new CustomEvent('media-activity',{detail:false}));
  await wait(()=>posts().length===48&&pic(20)?.naturalWidth&&pic(23)?.naturalWidth&&coversIdle(),'automatic next page and settled viewport');
  const shift=posts()[19].getBoundingClientRect().top-anchor;
  check(!!$('.ms-refresh')&&Math.abs(shift)<1,`background update during automatic paging: shift ${shift}px`);
  check(pages.length===2&&pages[1][2]===24&&Math.abs(pane.scrollTop-offset)<1,'exactly one automatic page without moving the anchor');
  check(!pic(0)&&pic(18)?.naturalWidth&&pic(23)?.naturalWidth,'upper and lower neighbours mounted after jump');
  const count=ids().filter(i=>i===2).length;jump(1);await wait(()=>pic(1)?.naturalWidth&&coversIdle(),'reverse cache');
  check(ids().filter(i=>i===2).length===count,'reverse scroll reuses disk cache');
  jump(22);await wait(()=>pic(22)?.naturalWidth&&pic(24)?.naturalWidth,'appended page');
  await delay(250);check(pages.length===2&&!$('.ms-results .search-tail'),'last page stops automatically');
  check(ids().includes(25)&&!ids().includes(48),'pagination retains intent and bounded window');
  holdNext=true;jump(40);await wait(()=>held,'pending batch');const old=held;type('second');
  await wait(()=>cancelled.includes(old.token)&&posts()[0]?.textContent.includes('fixture201'),'new search and cancellation');
  old.resolve();await delay(180);check(!writes.some(id=>old.items.includes(id))&&!ids().some(id=>id>=200),'late images ignored, new query initially cache only');
  pane.scrollTop=300;await wait(()=>pic(1)?.naturalWidth,'new search scroll');
  revoke();revoke=configurePreviewStore({account,root,searchPeers:new Set()});const before=batches.length;jump(19);await delay(400);
  check(batches.length===before,'revoked permissions stop remote work');
  revoke();revoke=configurePreviewStore({account,root,searchPeers:new Set(['-111','-222'])});
  type('short');await wait(()=>posts().length===1,'short list');await delay(250);
  pane.style.height='820px';await delay(90);
  check(!ids().includes(501)&&pane.scrollHeight===pane.clientHeight&&pic(0)?.naturalWidth===32,'short result initially uses embedded preview');
  await wait(()=>pic(0)?.naturalWidth===320,'short automatic cover');check(ids().includes(501)&&!pane.scrollTop,'short list upgrades without wheel');
  $('.ms-post').dispatchEvent(new WheelEvent('wheel',{deltaY:50,bubbles:true}));await delay(250);check(ids().filter(id=>id===501).length===1,'wheel does not repeat the fetched cover');
  // A cold batch stays in flight across several small, fast wheel movements.
  // Real timer + layout + observers: the first screen is still in view.
  await wait(coversIdle,'short idle');held=undefined;holdNext=true;type('slow');
  await wait(()=>held&&posts().length===24,'slow search first batch');
  const cold=held,firstVisible=pic(0),beforeId=cold.items[0];
  check(!!firstVisible?.dataset.embedded&&cold.items.every(id=>id>=701),'cold batch has a local poster');
  await delay(60);
  for(let i=0;i<4;i++){pane.scrollTop+=66;await delay(24)}
  await delay(950);
  check(firstVisible.getBoundingClientRect().bottom>pane.getBoundingClientRect().top&&firstVisible.isConnected,'same poster remains visible after quick wheel gesture');
  check(!cancelled.includes(cold.token)&&ids().filter(id=>id===beforeId).length===1,'still-visible cold transfer survives quick scrolling, no duplicate IPC');
  check(firstVisible.parentElement.querySelector('.search-cover-state')?.textContent==='封面加载中','slow visible transfer reports progress without replacing its poster');
  cold.resolve();await wait(()=>coversIdle()&&firstVisible.naturalWidth===320,'first batch delivered');
  check(!firstVisible.dataset.embedded&&writes.includes(beforeId),'retained cold transfer upgrades the intended poster');
  check(!firstVisible.parentElement.querySelector('.search-cover-state'),'ready cover clears its progress label');
  await wait(coversIdle,'before resource mode');
  held=undefined;holdNext=true;jump(19);await wait(()=>held,'far jump pending');
  const far=held;jump(2);await wait(()=>cancelled.includes(far.token),'obsolete batch cancelled');
  far.resolve();await wait(coversIdle,'reverse settle');
  check(!far.items.some(id=>writes.includes(id)),'obsolete transfers cannot update the new viewport');
  type('boundary');await wait(()=>posts()[0]?.textContent.includes('fixture801'),'boundary results');
  pane.scrollTop=pane.scrollHeight;
  const tick=()=>pane.dispatchEvent(new WheelEvent('wheel',{deltaY:610,bubbles:true}));
  for(let i=0;i<6;i++){tick();await delay(65)}
  check(pages.some(([text,,cursor])=>text==='boundary'&&cursor===24)&&!ids().some(id=>id>=810&&id<=824),'wheel at a pending page boundary defers transient cover work, not pagination');
  for(let i=0;i<15;i++){tick();await delay(65)}
  check(pic(23)?.naturalWidth===320,'a stalled local page cannot starve the visible covers during repeated wheel input');
  delayedPage.resolve();await wait(()=>posts().length===48,'delayed page resumes');
  pane.scrollTop=pane.scrollHeight;
  for(let i=0;i<7;i++){tick();await delay(65)}
  check(!$('.ms-results .search-tail')&&pic(47)?.naturalWidth===320,'wheel at the true end does not defer cover loading');
  await wait(coversIdle,'end of boundary test');
  all('.ms-mode button')[1].click();await wait(()=>$('.candidate-slot'),'resource mode');await delay(250);
  pane.style.height='610px';await delay(90);
  check(!ids().some(i=>i>=1000),'resource mode initially local');await delay(650);
  check(ids().some(i=>i>=1004)&&!ids().includes(1090),'resource mode automatically fills only visible rows');pane.scrollTop=310;
  await wait(()=>ids().some(i=>i>=1004)&&$('.candidate-slot[data-message="1004"] img')?.naturalWidth,'resource mode fetch');
  check(!ids().some(i=>forbidden.has(i))&&!$('.candidate-pick'),'resource posters only, restrictions remain');
  await wait(coversIdle,'resource idle');held=undefined;holdNext=true;pane.scrollTop=pane.scrollHeight;
  await wait(()=>all('.candidate-slot').length===96,'automatic resource page');
  check(pages.filter(p=>!p[1]).length===2&&pages.at(-1)[2]===90&&!$('.search-tail'),'resource scroll appends once and stops');
  await wait(()=>held,'page leave pending');render(false);await wait(()=>cancelled.includes(held.token),'page leave abort');held.resolve();await delay(120);
  check(!$('.search-page')&&!writes.some(id=>held.items.includes(id)),'leaving cancels outstanding cover batch');
  check(!fixture.length,'no media stream, history, frame, download, keyword or unrelated IPC');
 }catch(e){failures.push(e.message);trace.push({batches:batches.map(b=>b.ids),cancelled:cancelled.length,reads:reads.length,writes:writes.length})}
 finally{held?.resolve();app.unmount();revoke()}
 return {trace,failures,fixture};
};
