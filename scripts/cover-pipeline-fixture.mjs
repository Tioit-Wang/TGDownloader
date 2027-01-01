import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import Cover,{coversIdle} from '../src/Cover';
import {desktop} from '../src/desktop';
import {MediaContext} from '../src/mediaContext';
import {configurePreviewStore} from '../src/previewStore';

// Real IntersectionObserver and layout, but no feed/network work: isolate the
// scheduler's candidate window from metadata rendering and pagination costs.
export async function exercisePipeline(count){
 const trace=[],failures=[],fixture=[],batches=[],tokens=new Set(),cancelled=[],callbacks=new Map();
 const check=(ok,label)=>{trace.push({label,ok});if(!ok)failures.push(label)};
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 async function wait(fn,label){for(let i=0;i<300;i++){if(fn())return;await sleep(20)}throw Error(label)}
 const canvas=document.createElement('canvas');canvas.width=320;canvas.height=200;
 const pixel=canvas.toDataURL('image/jpeg').split(',')[1];
 const stream=count===200,gate=Promise.withResolvers(),held=Promise.withResolvers();
 let reader=0,serial=0,staleToken,slowDone=false;
 window.__TAURI_INTERNALS__={
  transformCallback(fn){callbacks.set(++serial,fn);return serial},unregisterCallback(id){callbacks.delete(id)},
  async invoke(cmd,args){
   if(cmd==='preview_cache'){if(!args.value)reader++;return args.value??null}
   if(cmd==='cancel_covers'){cancelled.push(args.token);return}
   if(cmd!=='media_covers'){fixture.push(cmd);throw Error('unexpected IPC')}
   const {choices,token,stream:channel}=args;
   if(!args.small||args.visit!=='fixture'||args.idle||args.comparison||!channel||!token||!/^[a-zA-Z0-9-]{1,64}$/.test(token)||tokens.has(token))fixture.push('contract');
   tokens.add(token);
   const ids=choices.map(c=>c.message_id-1),number=batches.push(ids);
   let sequence=0;
   const callback=callbacks.get(channel.id),send=index=>callback({index:sequence++,message:{index,value:pixel}});
   const end=()=>callback({index:sequence,end:true});
   if(stream&&number===1){
    for(let i=ids.length-1;i>=1;i--)send(i);
    send(1);send(-1);send(ids.length);
    // Invoke completion before index zero: duplicates/invalid slots must not
    // release the fence, and ready images must not wait for the slow one.
    void gate.promise.then(()=>{slowDone=true;send(0);end()});
   }else if(stream&&staleToken===null){
    staleToken=token;await held.promise;send(0);end();return {streamed:1,error:'封面请求已取消'};
   }else{
    for(let i=ids.length-1;i>=0;i--)send(i);
    end();
   }
   return {streamed:ids.length};
  },
 };
 const scope=JSON.stringify(['111','sandbox']),revoke=configurePreviewStore({account:'111',root:'sandbox',visit:'fixture'});
 const app=createRoot(document.getElementById('root')),started=performance.now();
 try{
  app.render(h(MediaContext.Provider,{value:{scope,proxy:''}},h('main',{className:'desk-pane',style:{width:800,height:400,overflowY:'scroll',overflowAnchor:'none',display:'grid',gridTemplateColumns:'repeat(4, 1fr)',gridAutoRows:100}},
   ...Array.from({length:count},(_,i)=>h('div',{key:i,style:{height:100,overflow:'hidden'}},h(Cover,{ahead:800,row:{peer:'-5',line:i+1,message_id:i+1,media_id:`document:${i+1}`,kind:'video',size:200}}))))));
  await wait(()=>batches.length,'initial batch');
  const pane=document.querySelector('main'),at=i=>pane.children[i].querySelector('img'),jump=i=>{pane.scrollTop=i/4*100};
  if(stream){
   await wait(()=>at(batches[0][1]).naturalWidth,'first streamed image');await sleep(120);
   check(!slowDone&&!at(batches[0][0]).src&&batches.length===1&&!coversIdle(),'slow first slot does not block paint or release fence early');
   gate.resolve();await wait(()=>at(batches[0][0]).naturalWidth&&coversIdle(),'late channel delivery');
   staleToken=null;jump(144);await wait(()=>staleToken,'stale batch submitted');
   const stale=batches.at(-1)[0],before=batches.length;
   for(const i of [128,112,96,80]){jump(i);await sleep(30)}
   await wait(()=>at(80).naturalWidth&&coversIdle(),'reverse viewport painted');
   check(cancelled.length===1&&cancelled[0]===staleToken,'fast scroll cancelled the exact obsolete token');
   held.resolve();await sleep(120);
   check(!at(stale).src,'late cancelled slot ignored');
   const first=batches[before];
   check(first.slice(0,16).every(i=>i>=80&&i<96),'all visible rows before prefetch after reversal');
   check(first.slice(16,20).every(i=>i>=76&&i<80)&&at(52).naturalWidth>0,'reverse nearest row and extended upward prefetch');
   check(batches.slice(before).flat().every(i=>i>=44&&i<=131),'no speculative fetch for intermediate jumps');
   const playbackStart=batches.length;
   window.dispatchEvent(new CustomEvent('media-activity',{detail:true}));
   jump(164);
   await wait(()=>at(164).naturalWidth&&at(179).naturalWidth,'visible workbench covers during playback');
   check(batches.slice(playbackStart).flat().every(i=>i>=164&&i<180),'playback only requests visible workbench covers');
   window.dispatchEvent(new CustomEvent('media-activity',{detail:false}));
   await wait(()=>at(184).naturalWidth&&coversIdle(),'workbench prefetch resumes after playback');
   const ipc=window.__TAURI_INTERNALS__,invoke=ipc.invoke;
   const preview={peer:'-5',message_id:900,media_id:'document:900',kind:'video',size:200};
   const frames=[];let id=0;
   ipc.invoke=async(cmd,args)=>{
    if(cmd!=='preview_frame')return invoke(cmd,args);
    if(args.close){await sleep(30);frames.push('close'+args.close);return 0}
    frames.push('open'+(++id));return id;
   };
   const frame=async()=>{const id=await desktop.previewFrame('',preview,'fixture');await desktop.previewFrame('',undefined,undefined,id)};
   await Promise.all([frame(),frame()]);
   check(frames.join()==='open1,close1,open2,close2','decoder lease extends through native close');
   const nativeTimer=window.setTimeout;
   try{
    window.setTimeout=(fn,ms,...args)=>nativeTimer(fn,ms===15000?25:ms,...args);
    ipc.invoke=async(cmd,args)=>{
     if(cmd!=='media_covers')return invoke(cmd,args);
     const callback=callbacks.get(args.stream.id);callback({index:0,end:true});return {streamed:1};
    };
    const result=await desktop.covers('','-5',[preview],false,'fixture',undefined,false,{receive(){}}).catch(error=>error);
    check(result instanceof Error&&result.message.includes('超时'),'lost final callback has bounded timeout');
   }finally{window.setTimeout=nativeTimer;ipc.invoke=invoke}
  }else{
   await wait(()=>coversIdle()&&at(0).naturalWidth,'first viewport');
   for(const n of [.2,.4,.6,.8,.5]){jump(Math.floor(count*n/4)*4);await sleep(25)}
   const stop=Math.floor(count/8)*4;
   await wait(()=>coversIdle()&&at(stop).naturalWidth&&at(stop+15).naturalWidth,'final viewport');
   check(batches.flat().length<=150&&reader<1200,'only bounded viewport windows read or dispatched');
  }
  check(Math.max(...batches.map(b=>b.length))===32&&batches.every(b=>new Set(b).size===b.length),'deduplicated batches <=32, full window exercised');
  check(!callbacks.size,'all channel end markers received');
  trace.push({count,batches:batches.map(b=>b.length),reader,ms:Math.round(performance.now()-started)});
 }catch(error){failures.push(error.message)}finally{gate.resolve();held.resolve();app.unmount();revoke()}
 return {trace,failures,fixture};
}
// A partial response can finish after the wait expires. Preserve the good
// slot; retry the rest once. A peer-specific backoff must not stall peers.
async function exerciseBackoff(){
 const trace=[],failures=[],fixture=[],calls=[],callbacks=new Map();
 const check=(ok,label)=>{trace.push({label,ok});if(!ok)failures.push(label)};
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const wait=async fn=>{for(let i=0;i<150;i++){if(fn())return;await sleep(20)}throw Error('cover recovery timeout')};
 const canvas=document.createElement('canvas');canvas.width=320;canvas.height=200;
 const pixel=canvas.toDataURL('image/jpeg').split(',')[1];
 let serial=0,phase='expired';
 window.__TAURI_INTERNALS__={
  transformCallback(fn){callbacks.set(++serial,fn);return serial},unregisterCallback(id){callbacks.delete(id)},
  async invoke(cmd,args){
   if(cmd==='preview_cache')return args.value??null;
   if(cmd==='comparison_wait')return 0;
   if(cmd!=='media_covers'){fixture.push(cmd);throw Error('unexpected IPC')}
   const ids=args.choices.map(c=>c.message_id);calls.push(ids);
   const callback=callbacks.get(args.stream.id);
   if(phase==='expired'&&calls.length===1){
    callback({index:0,message:{index:0,value:pixel}});callback({index:1,end:true});
    return {streamed:1,error:'平台等待，请稍后继续'};
   }
   callback({index:0,end:true});
   if(phase==='repeat')throw '平台等待尚未结束';
   if(phase==='peer'&&args.peer==='-5')throw '群组核验暂缓5秒';
   return ids.map(()=>pixel);
  },
 };
 const scope=JSON.stringify(['111','sandbox']),revoke=configurePreviewStore({account:'111',root:'sandbox'});
 const app=createRoot(document.getElementById('root'));
 const render=(ids)=>app.render(h(MediaContext.Provider,{value:{scope,proxy:''}},h('main',{className:'desk-pane'},
  ...ids.map(i=>h('div',{key:i,style:{height:84}},h(Cover,{ahead:500,row:{peer:i===6?'-6':'-5',line:i,message_id:i,media_id:`document:${i}`,kind:'video',size:200}}))))));
 const decoded=()=>[...document.querySelectorAll('main img')].filter(img=>img.naturalWidth>0).length;
 try{
  render([1,2,3]);await wait(()=>coversIdle()&&decoded()===3);
  check(calls.length===2&&calls[0].length===3&&calls[1].length===2&&!calls[1].includes(calls[0][0]),'expired wait retries only unfinished slots');
  phase='repeat';calls.length=0;render([4]);await wait(()=>calls.length>=2&&coversIdle());await sleep(200);
  check(calls.length===2&&!decoded(),'no busy loop on repeated expired wait');
  phase='peer';calls.length=0;render([5]);await wait(()=>calls.length===1);render([5,6]);await wait(()=>decoded()===1);
  check(calls.length===2&&calls[1][0]===6,'peer verification backoff does not stall a different group');
  render([]);await wait(coversIdle);check(!callbacks.size,'abandoned backoff cleared on unmount');
 }catch(error){failures.push(error.message)}finally{app.unmount();revoke()}
 return {trace,failures,fixture};
}
window.exerciseWater=()=>location.search==='?pipelineBackoff'?exerciseBackoff():exercisePipeline(Number(location.search.slice('?pipeline'.length)));
