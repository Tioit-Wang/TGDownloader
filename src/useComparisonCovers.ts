import {useEffect,useRef,useState} from 'react';
import {comparisonBatch,holdGridCovers} from './Cover';
import {coverBatchSize as batchSize} from './desktop';
import {useMedia} from './mediaContext';
import {previewSession,usePreviewWorkspace} from './previewStore';
import {fingerprint,type CoverSample} from './duplicateMatching';
import type {CandidateItem} from './candidateModel';
import {labels,type Event,type Failure} from './comparisonDiagnostics';

type Phase='checking'|'downloading'|'incomplete'|'comparing'|'done';
type Progress={phase:Phase;done:number;total:number;failed:number;downloaded:number;missing:number;reasons:string;wait?:number;platform?:boolean};
const initial:Progress={phase:'checking',done:0,total:0,failed:0,downloaded:0,missing:0,reasons:''};

function tick(signal:AbortSignal){
 return new Promise<void>(resolve=>{
  function finish(){clearTimeout(timer);signal.removeEventListener('abort',finish);resolve()}
  const timer=setTimeout(finish,1000);
  signal.addEventListener('abort',finish,{once:true});
 });
}

export function useComparisonCovers(items:CandidateItem[],cacheOnly:boolean){
 const {scope,proxy}=useMedia();
 const registration=usePreviewWorkspace();
 const [progress,report]=useState(initial);
 const [retry,repeat]=useState(0);
 // An intentionally blank frame has a cover but no reliable visual signature.
 const prepared=useRef(new Map<string,CoverSample['print']|undefined>());
 const filled=useRef(0);
 useEffect(holdGridCovers,[]);
 useEffect(()=>{prepared.current=new Map();filled.current=0},[items,scope,registration]);
 useEffect(()=>{
  const controller=new AbortController(),{signal}=controller;
  const session=previewSession(scope,registration);
  const live=()=>!signal.aborted&&(!session||session.current());
  const prints=prepared.current;
  const media=items.filter(item=>item.previewable);
  const counts:Partial<Record<Event,number>>={};
  const record=(event:Event)=>{counts[event]=(counts[event]??0)+1};
  const status:Progress={...initial,total:media.length,downloaded:filled.current};
  const started=performance.now();
  function log(phase:string){
   console.debug('[comparison-covers]',JSON.stringify({phase,retry,total:media.length,ms:Math.round(performance.now()-started),remaining:status.total-status.done,seconds:status.wait??0,...counts}));
  }
  async function pause(seconds:number,platform:boolean){
   const end=performance.now()+seconds*1000;
   status.platform=platform;status.wait=seconds;log('waiting');
   while(live()&&status.wait>0){
    report({...status});await tick(signal);
    status.wait=Math.max(0,Math.ceil((end-performance.now())/1000));
   }
   if(live())report({...status});
  }
  async function platformPause(){
   if(!session)return false;
   let waited=false;
   while(live()){
    const seconds=await session.remainingWait().catch(()=>-1);
    if(!live()||!Number.isSafeInteger(seconds)||seconds<0)return false;
    if(seconds===0)return waited;
    record('platformWait');await pause(seconds,true);waited=true;
   }
   return false;
  }
  async function prepare(batch:CandidateItem[],local:boolean){
   const processed=new Set<number>();
   async function analyze(i:number,url:string){
    if(!live()||processed.has(i))return;
    processed.add(i);
    const print=await fingerprint(url);
    if(!live())return;
    prints.set(batch[i].key,print);record(print?'ready':'flat');
    if(!local){status.downloaded=++filled.current;status.done++;report({...status})}
   }
   const replies=await comparisonBatch(scope,proxy,batch.map(item=>item.row),local,signal,record,async(i,url)=>{
    try{await analyze(i,url)}catch{/* Mark only this slot below. */}
   });
   return Promise.all(replies.map(async (reply,i)=>{
    if(typeof reply!=='string')return reply;
    try{await analyze(i,reply)}catch{/* Fall through to a scoped failure. */}
    return prints.has(batch[i].key)?undefined:{reason:'fingerprint' as const,wait:undefined};
   }));
  }
  const missing:CandidateItem[]=[];
  function stop(reason:Failure){
   const remaining=status.total-status.done;
   counts[reason]=(counts[reason]??0)+remaining;status.failed+=remaining;
  }
  async function run(){
   report({...status});
   for(let i=0;i<media.length&&live();i+=batchSize){
    const batch=media.slice(i,i+batchSize);
    const cold=batch.filter(item=>!prints.has(item.key));
    if(cold.length)await prepare(cold,true);
    if(!live())return;
    missing.push(...cold.filter(item=>!prints.has(item.key)));
    status.done+=batch.length;status.missing=missing.length;report({...status});
   }
   if(!live())return;
   log('checked');status.total=missing.length;status.done=0;status.phase='downloading';
   if(!missing.length)return;
   report({...status});
   if(cacheOnly||registration?.localOnly){await platformPause();if(live())stop('offline');return}
   let waits=0,platformRetries=0;
   while(missing.length&&live()){
    const peer=missing[0].row.peer;
    let size=1;
    while(size<batchSize&&size<missing.length&&missing[size].row.peer===peer)size++;
    const batch=missing.splice(0,size);
    const replies=await prepare(batch,false);
    if(!live())return;
    const deferred:CandidateItem[]=[];
    let wait=0,reason:Failure|undefined;
    for(const [i,item] of batch.entries()){
     const reply=replies[i];
     if(prints.has(item.key))continue;
     const failure=reply?.reason??'empty';
     if(failure==='verify'||failure==='cooldown'||failure==='scope'){
      deferred.push(item);reason=failure;wait=reply?.wait??0;continue;
     }
     record(failure);status.failed++;status.done++;
    }
    report({...status});
    if(!reason)continue;
    missing.unshift(...deferred);
    if(reason==='verify'&&wait&&waits++<2){record(wait===5?'wait5':'wait10');await pause(wait,false);continue}
    if(reason==='cooldown'&&platformRetries++<3&&await platformPause())continue;
    stop(reason);return;
   }
  }
  void run().catch(()=>{if(live())stop('request')}).then(()=>{
   if(!live())return;
   status.reasons=(Object.keys(labels) as Failure[]).filter(k=>counts[k]).map(k=>`${labels[k]} ${counts[k]} 张`).join('；');
   log(status.failed?'incomplete':'prepared');
   report({...status,phase:status.failed?'incomplete':'comparing'});
  });
  return ()=>controller.abort();
 },[items,scope,proxy,registration,cacheOnly,retry]);
 useEffect(()=>{
  if(progress.phase!=='comparing')return;
  const frame=requestAnimationFrame(()=>report(p=>p.phase==='comparing'?{...p,phase:'done'}:p));
  return ()=>cancelAnimationFrame(frame);
 },[progress.phase]);
 return {progress,prints:prepared.current,retry:()=>repeat(n=>n+1),proceed:()=>report(p=>({...p,phase:'comparing'}))};
}
